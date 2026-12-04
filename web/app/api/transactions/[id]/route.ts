import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/server-auth";
import { supabaseRestAsUser } from "@/lib/supabase/rest";

export const runtime = "nodejs";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const error = (message: string, status: number) => NextResponse.json({ error: message }, { status });

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireAdmin(req);
    const { id } = await params;
    if (!uuid.test(id)) return error("잘못된 정정 요청입니다.", 400);
    const res = await supabaseRestAsUser("/rpc/stock_correction_result", me.token, {
      method: "POST", body: JSON.stringify({ p_request_id: id }),
    });
    if (!res.ok) return error("정정 상태를 확인할 수 없습니다.", 503);
    return NextResponse.json({ result: JSON.parse(await res.text()) }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "";
    if (message.includes("Unauthorized")) return error("다시 로그인해 주세요.", 401);
    if (message.includes("Forbidden")) return error("관리자만 이력을 정정할 수 있습니다.", 403);
    return error("정정 상태를 확인할 수 없습니다.", 503);
  }
}

async function correct(req: Request, id: string, remove: boolean) {
  try {
    const me = await requireAdmin(req);
    const requestId = req.headers.get("Idempotency-Key");
    if (!uuid.test(id) || !requestId || !uuid.test(requestId)) return error("정정 요청을 다시 열어 주세요.", 400);
    const body = remove ? null : await req.json().catch(() => null);
    if (!remove && (!body || !["IN","OUT"].includes(body.txType) ||
        typeof body.qty !== "number" || !Number.isFinite(body.qty) || body.qty <= 0 ||
        typeof body.createdAt !== "string" || Number.isNaN(Date.parse(body.createdAt)) ||
        typeof body.isBGrade !== "boolean" || (body.memo !== null && typeof body.memo !== "string"))) {
      return error("수량, 등급 및 작업일자를 확인해 주세요.", 400);
    }
    const res = await supabaseRestAsUser("/rpc/correct_stock_entry", me.token, {
      method: "POST",
      body: JSON.stringify({
        p_request_id: requestId, p_entry_id: id, p_delete: remove,
        p_tx_type: body?.txType ?? null, p_qty: body?.qty ?? null,
        p_memo: body?.memo ?? null, p_created_at: body?.createdAt ?? null, p_is_b_grade: body?.isBGrade ?? null,
      }),
    });
    const result = JSON.parse(await res.text());
    if (res.ok && result?.ok === true) return NextResponse.json(result);
    switch (result?.message) {
      case "Entry not found": return error("정정할 이력을 찾을 수 없습니다. 목록을 갱신해 주세요.", 404);
      case "Protected entry": return error("보정 이력은 수정하거나 삭제할 수 없습니다.", 422);
      case "Linked reclassification": return error("재분류와 연결됐을 수 있는 이력입니다. 이 행만 정정할 수 없습니다.", 422);
      case "Correction would reduce insufficient stock": return error("정정하면 전체 또는 등급별 재고가 부족해집니다.", 422);
      case "Correction conflict": return error("기존 정정 요청과 충돌합니다. 이력을 먼저 확인해 주세요.", 409);
      case "Admin required": return error("관리자만 이력을 정정할 수 있습니다.", 403);
    }
    if (result?.code === "PGRST202") return error("이력 정정 업데이트가 필요합니다. 관리자에게 문의해 주세요.", 424);
    if (result?.code === "22023" || result?.code === "22003") return error("정정 수량을 확인해 주세요.", 422);
    return error("정정 완료 여부를 확인할 수 없습니다. 이력을 확인해 주세요.", 503);
  } catch (e) {
    const message = e instanceof Error ? e.message : "";
    if (message.includes("Unauthorized")) return error("다시 로그인해 주세요.", 401);
    if (message.includes("Forbidden")) return error("관리자만 이력을 정정할 수 있습니다.", 403);
    return error("정정 완료 여부를 확인할 수 없습니다. 이력을 확인해 주세요.", 503);
  }
}
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return correct(req, (await params).id, false);
}
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return correct(req, (await params).id, true);
}
