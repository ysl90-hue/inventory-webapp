import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";

const url = "http://127.0.0.1:3103";
const chromePath = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profile = await mkdtemp(`${process.env.TMPDIR || "/tmp"}/inventory-browser-`);
const chrome = spawn(chromePath, [
  "--headless", "--no-first-run", "--disable-background-networking",
  "--remote-debugging-port=9313", `--user-data-dir=${profile}`, "about:blank",
], { stdio: "ignore" });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn) {
  for (let i = 0; i < 160; i++) {
    const result = await fn().catch(() => null);
    if (result) return result;
    await sleep(125);
  }
  throw new Error("Timed out waiting for browser state");
}
try {
  const targets = await until(async () => await (await fetch("http://127.0.0.1:9313/json/list")).json());
  const socket = new WebSocket(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
  const pending = new Map();
  let id = 0;
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  const cfg = await readFile("web/.env.local", "utf8");
  const host = new URL(cfg.match(/^NEXT_PUBLIC_SUPABASE_URL\s*=\s*["']?([^"'\s]+)/m)[1]).hostname;
  const user = { id: "mock-user", email: "mock@example.invalid", aud: "authenticated" };
  const session = { access_token: "fake-token", refresh_token: "fake-refresh", expires_at: 2000000000, user };
  const parts = Array.from({ length: 36 }, (_, i) => ({
    id: String(i), item_number: String(1000 + i), designation: "테스트 부품 " + i + " 길이가 긴 품목명".repeat(6),
    location: "TEST", position: "A01", current_stock: 0, normal_stock: 0, b_grade_stock: 0,
    updated_at: "2026-12-04T00:00:00Z", created_at: "2026-12-04T00:00:00Z",
  }));
  let stockPosts = 0;
  const stockPayloads = [];
  const corrections = [];
  let viewerRole = "admin";
  let inventoryReads = 0;
  let staleNextRead = false;
  let failNextRead = false;
  socket.addEventListener("message", async (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id) {
      const job = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) job.reject(msg.error);
      else job.resolve(msg.result);
      return;
    }
    if (msg.method !== "Fetch.requestPaused") return;
    const { requestId, request } = msg.params;
    const target = new URL(request.url);
    if (target.origin === url && target.pathname.startsWith("/api/transactions/")) {
      const method = request.method;
      const key = Object.entries(request.headers).find(([name]) => name.toLowerCase() === "idempotency-key")?.[1];
      if (method !== "GET") corrections.push({ method, key, body: request.postData ?? null });
      const ok = method === "GET" || corrections.filter((entry) => entry.method === method).length > 1;
      const data = method === "GET" ? { result: { ok: true } } : ok ? { ok: true } : { error: "모의 응답 손실" };
      await send("Fetch.fulfillRequest", {
        requestId, responseCode: ok ? 200 : 503,
        responseHeaders: [{ name: "Content-Type", value: "application/json" }],
        body: Buffer.from(JSON.stringify(data)).toString("base64"),
      });
      return;
    }
    if (target.origin === url && target.pathname === "/api/stock" && request.method === "POST") {
      stockPosts += 1;
      stockPayloads.push(JSON.parse(request.postData));
      await sleep(250);
      await send("Fetch.fulfillRequest", {
        requestId, responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "application/json" }],
        body: Buffer.from(JSON.stringify(stockPosts !== 2 ? { ok: true, workDate: "2026-12-01" } : {})).toString("base64"),
      });
      return;
    }
    if (target.origin === url && !target.pathname.startsWith("/api/") &&
        (request.method === "GET" || request.method === "HEAD")) {
      await send("Fetch.continueRequest", { requestId });
      return;
    }
    if (target.pathname === "/api/parts") {
      inventoryReads += 1;
      if (staleNextRead) {
        staleNextRead = false;
        await sleep(700);
        await send("Fetch.fulfillRequest", {
          requestId, responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "application/json" }],
          body: Buffer.from(JSON.stringify({ data: parts.map(part => ({ ...part, current_stock: 1 })) })).toString("base64"),
        });
        return;
      }
      if (failNextRead) {
        failNextRead = false;
        await send("Fetch.fulfillRequest", { requestId, responseCode: 503 });
        return;
      }
    }
    const data = ({
      "/api/parts": { data: parts },
      "/api/me": { data: { role: viewerRole, displayName: "Mock" } },
      "/api/transactions": {
        data: [{ id: "mock-tx", part_id: "0", tx_type: "IN", qty: 3, is_b_grade: false,
          parts: parts[0], created_at: "2026-12-04T00:00:00Z", memo: "테스트 메모".repeat(30) }],
        total: 101, recentDates: { lastIn: "2026-12-04T00:00:00Z" },
      },
      "/api/app-version": { version: "v2.3.1" },
      "/api/stock": { result: null },
    })[target.pathname] || { data: [] };
    await send("Fetch.fulfillRequest", {
      requestId, responseCode: request.method === "GET" ? 200 : 405,
      responseHeaders: [{ name: "Content-Type", value: "application/json" }],
      body: Buffer.from(JSON.stringify(data)).toString("base64"),
    });
  });
  async function evaluate(expression) {
    const result = await send("Runtime.evaluate", { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? expression);
    return result.result.value;
  }
  await send("Page.enable");
  await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `document.cookie = ${JSON.stringify("sb-" + host.split(".")[0] + "-auth-token=base64-" + Buffer.from(JSON.stringify(session)).toString("base64url") + "; path=/")};`,
  });
  await send("Page.navigate", { url: url + "/management" });
  await until(() => evaluate('Boolean(document.querySelector(".lowStock"))'));
  await until(() => evaluate('Boolean(document.querySelector(".releaseModal .actions button"))'));
  await evaluate('document.querySelector(".releaseModal .actions button").click()');
  const low = 'document.querySelector(\'dialog[aria-label="부족 재고 품목 보기"]\')';
  const recent = 'document.querySelector(\'dialog[aria-label="선택 품목 최근 이력"]\')';
  for (const width of [1920, 1440, 1280, 1024, 820, 768, 320, 390]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 680, deviceScaleFactor: 1, mobile: false });
    await sleep(200);
    assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"), true, `horizontal overflow at ${width}px`);
    if (process.env.INVENTORY_SCREENSHOT_PREFIX) {
      const screenshot = await send("Page.captureScreenshot", { format: "png" });
      await writeFile(`${process.env.INVENTORY_SCREENSHOT_PREFIX}-${width}.png`, Buffer.from(screenshot.data, "base64"));
    }
    await evaluate('document.querySelector(".lowStock").click()');
    const openRecent = `[...${low}.querySelectorAll("button")].find(button => button.textContent.trim() === "최근 이력")`;
    await until(() => evaluate(`Boolean(${openRecent})`));
    const firstScroll = await evaluate(`(() => {
      const modal = ${low}.querySelector(".scannerModal");
      modal.scrollTop = 240;
      const buttons = [...modal.querySelectorAll("button")].filter(button => button.textContent.trim() === "최근 이력");
      const trigger = buttons.find(button => {
        const rect = button.getBoundingClientRect();
        return rect.top > 180 && rect.bottom < 610;
      }) || buttons[0];
      trigger.focus({ preventScroll: true });
      trigger.click();
      return modal.scrollTop;
    })()`);
    await until(() => evaluate(`Boolean(${recent}?.open)`));
    const point = await evaluate(`(() => {
      const dialog = ${recent};
      const button = dialog.querySelector("button");
      const bounds = button.getBoundingClientRect();
      const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
      return { x, y, onTop: dialog.contains(document.elementFromPoint(x, y)) };
    })()`);
    assert.equal(point.onTop, true);
    assert.equal(await evaluate('getComputedStyle(document.documentElement).overflow'), "hidden");
    assert.equal(await evaluate(`(() => {
      ${low}.querySelector("button").focus();
      return ${recent}.contains(document.activeElement);
    })()`), true);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
    await until(() => evaluate(`!${recent}`));
    assert.equal(await evaluate(`${low}.querySelector(".scannerModal").scrollTop`), firstScroll);
    assert.equal(await evaluate(`${low}.contains(document.activeElement)`), true);
    await evaluate(`${low}.querySelector("button").click()`);
    await until(() => evaluate('!document.querySelector("dialog[open]")'));
    assert.notEqual(await evaluate('getComputedStyle(document.documentElement).overflow'), "hidden");
    console.log(`${width}px: low stock → recent history → close → return passed`);
  }
  function dialog(label) {
    return `document.querySelector(${JSON.stringify('dialog[aria-label="' + label + '"]')})`;
  }
  async function clickButton(scope, label) {
    const button = `[...${scope}.querySelectorAll("button")].find(button => button.textContent.trim() === ${JSON.stringify(label)})`;
    await until(() => evaluate(`Boolean(${button})`));
    await evaluate(`${button}.click()`);
  }
  async function capture(name) {
    if (!process.env.INVENTORY_SCREENSHOT_PREFIX) return;
    const screenshot = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(`${process.env.INVENTORY_SCREENSHOT_PREFIX}-${name}.png`, Buffer.from(screenshot.data, "base64"));
  }
  await evaluate('document.querySelector(".registered").click()');
  const stock = dialog("입고 등록 품목 전체 보기");
  await evaluate(`${stock}.querySelector('input[type="checkbox"]').click()`);
  await clickButton(stock, "선택 품목 라벨 인쇄");
  const print = dialog("A4 라벨 인쇄");
  assert.equal(await evaluate(`${print}.open && ${print}.contains(document.activeElement)`), true);
  await clickButton(print, "바코드");
  assert.equal(await evaluate(`${print}.querySelectorAll(".labelCard").length`), 36);
  await clickButton(print, "닫기");
  assert.equal(await evaluate(`${stock}.querySelector('input[type="checkbox"]').checked`), true);
  await clickButton(stock, "닫기");
  console.log("Registered parts → label preview → close: selection retained");
  await evaluate('document.querySelector(".registered").click()');
  await clickButton(stock, "수정");
  await until(() => evaluate('document.querySelector(".adminMainPanel")?.textContent.includes("수정 저장")'));
  await capture("part-edit");
  await clickButton("document", "재고관리");

  await evaluate('document.querySelector(".todayFlow").click()');
  const history = dialog("입고/사용 이력");
  await until(() => evaluate(`${history}?.textContent.includes("처리 수량") && ${history}.textContent.includes("1 / 2 페이지")`));
  await capture("history");
  await clickButton(history, "다음 100건");
  await until(() => evaluate(`${history}.textContent.includes("2 / 2 페이지")`));
  await evaluate(`(() => {
    const RealDate = Date;
    window.fixtureHistoryClock = "2026-12-04T21:59:00Z";
    window.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [window.fixtureHistoryClock])); }
    };
    window.restoreHistoryClock = () => { window.Date = RealDate; };
  })()`);
  await clickButton(history, "오늘");
  await until(() => evaluate(`[...${history}.querySelectorAll('input[type=date]')].every(input => input.value === "2026-12-04")`));
  await evaluate(`window.fixtureHistoryClock = "2026-12-04T22:00:00Z";
    document.dispatchEvent(new Event("visibilitychange"));`);
  await until(() => evaluate(`[...${history}.querySelectorAll('input[type=date]')].every(input => input.value === "2026-12-05")`));
  await evaluate("window.restoreHistoryClock()");
  console.log("Today history rolls over at 07:00 KST");
  await clickButton(history, "초기화");
  await clickButton(history, "수정");
  const edit = dialog("최근 이력 수정");
  await clickButton(edit, "수정 저장");
  const confirm = dialog("최근 이력 작업 확인");
  assert.equal(await evaluate(`${confirm}.open && ${confirm}.contains(document.activeElement)`), true);
  await clickButton(confirm, "취소");
  assert.equal(await evaluate(`${edit}.open && ${edit}.contains(document.activeElement)`), true);
  await clickButton(edit, "취소");
  await clickButton(history, "닫기");
  console.log("History → edit → confirmation → cancel: edit restored");
  await evaluate('document.querySelector(".todayFlow").click()');
  await clickButton(history, "수정");
  await clickButton(edit, "수정 저장");
  await clickButton(confirm, "수정 진행");
  await until(async () => corrections.length === 1);
  await send("Page.reload");
  await clickButton("document", "서버 결과 확인");
  await clickButton(dialog("최근 이력 작업 완료"), "닫기");
  assert.equal(corrections.length, 1);
  await evaluate('document.querySelector(".todayFlow").click()');
  await clickButton(history, "삭제");
  await clickButton(confirm, "삭제 진행");
  await until(async () => corrections.length === 2);
  await send("Page.reload");
  await clickButton("document", "같은 정정 요청 다시 보내기");
  await clickButton(dialog("최근 이력 작업 완료"), "닫기");
  assert.deepEqual(corrections[1], corrections[2]);
  assert.ok(corrections[2].key);
  console.log("Correction survives reload: PATCH result lookup and exact DELETE replay");
  await clickButton("document", "TEST 36");
  await clickButton("document", "입고");
  await clickButton("document", "선택");
  await clickButton("document", "+1");
  const basket = 'document.querySelector(".txBasketPanel")';
  assert.equal(await evaluate(`${basket}.querySelector(".quantityInput").value`), "2");
  for (const part of parts) {
    part.current_stock = 8;
    part.normal_stock = 8;
  }
  await clickButton("document", "새로고침");
  await until(() => evaluate(`${basket}.textContent.includes("현재 재고 8")`));
  staleNextRead = true;
  const readsBeforeRace = inventoryReads;
  await clickButton("document", "새로고침");
  await until(async () => inventoryReads > readsBeforeRace);
  await clickButton("document", "새로고침");
  await sleep(900);
  assert.equal(await evaluate(`${basket}.textContent.includes("현재 재고 8")`), true);
  failNextRead = true;
  await clickButton("document", "새로고침");
  await until(() => evaluate('document.body.textContent.includes("재고 정보를 갱신하지 못했습니다")'));
  for (const part of parts) part.current_stock = 9;
  await evaluate(`(() => {
    const now = Date.now;
    Date.now = () => now() + 31_000;
    document.dispatchEvent(new Event("visibilitychange"));
    Date.now = now;
  })()`);
  await until(() => evaluate(`${basket}.textContent.includes("현재 재고 9")`));
  assert.equal(await evaluate('document.body.textContent.includes("재고 정보를 갱신하지 못했습니다")'), false);
  console.log("Out-of-order responses rejected; return after 31s recovered from refresh error");
  assert.equal(await evaluate(`${basket}.querySelector(".quantityInput").value`), "2");
  await evaluate('document.querySelector(".todayFlow").click()');
  await clickButton(history, "닫기");
  assert.equal(await evaluate(`${basket}.querySelector(".quantityInput").value`), "2");
  await clickButton("document", "사용");
  await clickButton(dialog("작업 유형 변경 확인"), "취소");
  assert.equal(await evaluate(`${basket}.querySelector(".quantityInput").value`), "2");
  assert.equal(await evaluate(`${basket}.textContent.includes("전체 입고처리")`), true);
  assert.equal(await evaluate('document.querySelector(".basketJump").getAttribute("href")'), "#work-basket");
  await evaluate('document.querySelector(".basketJump").click()');
  await until(() => evaluate('location.hash === "#work-basket"'));
  assert.equal(await evaluate(`${basket}.querySelector(".quantityInput").value`), "2");
  console.log("Category search → basket → quantity → refreshed stock → history → cancel type change passed");
  await evaluate(`(() => {
    const RealDate = Date;
    window.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : ["2026-12-04T22:01:00Z"])); }
    };
    [...${basket}.querySelectorAll("button")].find(button => button.textContent.trim() === "전체 입고처리").click();
    window.Date = RealDate;
  })()`);
  const save = dialog("작업 바구니 저장 확인");
  await until(() => evaluate(`${save}?.textContent.includes("2026-12-05")`));
  await clickButton(save, "다시 확인");
  await evaluate(`(() => {
    const input = document.getElementById("basket-work-date");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "2026-12-01");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await evaluate('[...document.querySelectorAll("button")].filter(button => button.textContent.trim() === "선택")[1].click()');
  await evaluate('[...document.querySelectorAll("button")].filter(button => button.textContent.trim() === "선택")[2].click()');
  await clickButton(basket, "전체 입고처리");
  assert.equal(await evaluate(`${save}.textContent.includes("2026-12-01")`), true);
  console.log("KST work-date cutoff preview and manually selected work date verified");
  await clickButton(save, "다시 확인");
  await clickButton(basket, "자동 적용");
  await clickButton(basket, "전체 입고처리");
  await evaluate(`(() => {
    const button = [...${save}.querySelectorAll("button")].find(button => button.textContent.trim() === "전체 입고처리");
    button.click();
    button.click();
  })()`);
  const result = dialog("작업 바구니 처리 결과");
  await until(() => evaluate(`${result}?.textContent.includes("저장 여부를 확인할 수 없습니다")`));
  assert.equal(stockPosts, 2);
  assert.equal(stockPayloads[0].workDate, null);
  assert.equal(stockPayloads[1].workDate, "2026-12-01");
  assert.equal(await evaluate(`${basket}.querySelectorAll(".quantityInput").length`), 2);
  assert.equal(await evaluate(`${result}.textContent.includes("미처리")`), true);
  console.log("Double submit → confirmed success + uncertain reply → only unresolved item retained");
  assert.equal(await evaluate(`${result}.textContent.includes("저장 여부 불확실")`), true);
  await clickButton(result, "닫기");
  assert.equal(await evaluate(`${basket}.querySelector(".txSaveButton").disabled`), true);
  assert.equal(await evaluate(`${basket}.textContent.includes("확인 후 제외")`), true);
  assert.equal(stockPosts, 2);
  console.log("Uncertain item blocks a second submission");
  await evaluate('window.confirm = () => false');
  await clickButton(basket, "확인 후 제외");
  assert.equal(await evaluate(`${basket}.querySelectorAll(".quantityInput").length`), 2);
  await send("Page.reload");
  await until(() => evaluate(`${basket}?.textContent.includes("저장 여부 확인이 필요한 이전 작업")`));
  await evaluate('window.confirm = () => false');
  await clickButton(basket, "확인 후 제한 해제");
  assert.equal(await evaluate(`${basket}.textContent.includes("저장 여부 확인이 필요한 이전 작업")`), true);
  await evaluate('window.confirm = () => true');
  await clickButton(basket, "확인 후 제한 해제");
  await until(() => evaluate(`!${basket}.textContent.includes("저장 여부 확인이 필요한 이전 작업")`));
  assert.equal(stockPosts, 2);
  console.log("Mixed partial batch, cancel, reload and confirmed review release passed");
  viewerRole = "user";
  await evaluate(`(() => {
    localStorage.setItem("inventory-review-v2:mock-user:1", "pending");
    localStorage.setItem("inventory-review-v2:mock-user:2", "pending");
  })()`);
  await send("Page.reload");
  await until(() => evaluate(`[...${basket}.querySelectorAll("button")].filter(button => button.textContent === "확인 후 제한 해제").length === 2`));
  await evaluate('window.confirm = () => true');
  await clickButton(basket, "확인 후 제한 해제");
  assert.equal(await evaluate(`[...${basket}.querySelectorAll("button")].filter(button => button.textContent === "확인 후 제한 해제").length`), 1);
  await clickButton("document", "품종등록");
  await until(() => evaluate('document.body.textContent.includes("품종등록은 관리자 계정만 사용할 수 있습니다.")'));
  await evaluate('document.querySelector(".todayFlow").click()');
  await until(() => evaluate(`${history}?.textContent.includes("처리 수량")`));
  assert.equal(await evaluate(`[...${history}.querySelectorAll("button")].some(button => ["수정", "삭제"].includes(button.textContent.trim()))`), false);
  assert.equal(stockPosts, 2);
  console.log("Two persisted reviews remain independent; mocked worker sees no admin history actions");
  await clickButton(history, "닫기");
  const original = stockPayloads[1];
  await evaluate(`localStorage.removeItem("inventory-review-v2:mock-user:1");
    localStorage.setItem("inventory-review-v2:mock-user:2", ${JSON.stringify(JSON.stringify({
    requestId: original.requestId,
    itemId: "original-row",
    payload: { ...original, memo: original.memo ?? "" },
  }))})`);
  await send("Page.reload");
  await until(() => evaluate(`${basket}?.textContent.includes("저장 여부 확인이 필요한 이전 작업")`));
  await evaluate('window.confirm = () => true');
  await clickButton(basket, "같은 요청 다시 보내기");
  await until(async () => stockPosts >= 3).catch(async (error) => {
    throw new Error(`Retry POST count ${stockPosts}; UI alerts: ${await evaluate('[...document.querySelectorAll("[role=alert], .panel")].map(el => el.textContent).filter(t => t.includes("Error:")).join(" ")')}`, { cause: error });
  });
  assert.equal(stockPosts, 3);
  assert.deepEqual(stockPayloads[2], original);
  assert.notEqual(stockPayloads[0].requestId, original.requestId);
  console.log("Retry reuses the exact stored request ID and work-date payload");
  socket.close();
} finally {
  if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = new Promise((resolve) => chrome.once("exit", resolve));
    chrome.kill();
    await exited;
  }
  await rm(profile, { recursive: true, force: true });
}
