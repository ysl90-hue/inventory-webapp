import { NextRequest, NextResponse } from "next/server";
import { supabaseRestAsUser } from "@/lib/supabase/rest";

export const runtime = "nodejs";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function error(message: string, status: number) {
  return NextResponse.json({ error: message }, { status });
}

function bearer(req: Request) {
  return req.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
}

export async function GET(req: NextRequest) {
  const token = bearer(req);
  if (!token) return error("다시 로그인해 주세요.", 401);
  const id = req.nextUrl.searchParams.get("requestId");
  if (!id || !uuid.test(id)) return error("잘못된 저장 요청입니다.", 400);
  try {
    const res = await supabaseRestAsUser("/rpc/stock_operation_result", token, {
      method: "POST", body: JSON.stringify({ p_request_id: id }),
    });
    if (!res.ok) return error("저장 상태를 확인할 수 없습니다.", res.status === 401 ? 401 : 503);
    return NextResponse.json({ result: JSON.parse(await res.text()) }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return error("저장 상태를 확인할 수 없습니다.", 503);
  }
}

export async function POST(req: NextRequest) {
  const token = bearer(req);
  if (!token) return error("다시 로그인해 주세요.", 401);
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body.requestId !== "string" || !uuid.test(body.requestId) ||
        typeof body.partId !== "string" || !uuid.test(body.partId) ||
        !["IN", "OUT"].includes(body.txType) || typeof body.qty !== "number" ||
        !Number.isFinite(body.qty) || body.qty <= 0 || body.qty >= 1e10 ||
        (body.workDate !== null && (typeof body.workDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.workDate))) ||
        typeof body.isBGrade !== "boolean" || typeof body.reclassifyToBGrade !== "boolean" ||
        (body.memo !== null && typeof body.memo !== "string")) {
      return error("작업 정보가 올바르지 않습니다. 화면을 새로고침하고 입력값을 확인해 주세요.", 400);
    }
    const res = await supabaseRestAsUser("/rpc/save_stock_operation", token, {
      method: "POST",
      body: JSON.stringify({
        p_request_id: body.requestId, p_part_id: body.partId,
        p_tx_type: body.txType, p_qty: body.qty, p_memo: body.memo,
        p_work_date: body.workDate, p_is_b_grade: body.isBGrade, p_reclassify: body.reclassifyToBGrade,
      }),
    });
    const data = JSON.parse(await res.text());
    if (res.ok && data?.ok === true) return NextResponse.json(data);
    if (res.status === 401 || res.status === 403) return error("저장 권한을 확인하고 다시 로그인해 주세요.", res.status);
    if (data?.message === "Stock request conflict") return error("저장 요청이 기존 작업과 충돌합니다. 처리 상태를 확인해 주세요.", 409);
    if (data?.message === "Insufficient stock: B_GRADE") return error("B급 재고가 부족합니다. 현재 재고를 확인해 주세요.", 422);
    if (data?.message === "Insufficient stock: NORMAL") return error("정상품 재고가 부족합니다. 현재 재고를 확인해 주세요.", 422);
    if (data?.message === "Part not found") return error("해당 품목을 찾을 수 없습니다.", 404);
    if (data?.code === "PGRST202") return error("저장 기능 업데이트가 필요합니다. 관리자에게 문의해 주세요.", 424);
    if (data?.code === "22023" || data?.code === "22008" || data?.code === "22007" || data?.code === "22003") {
      return error("수량 또는 작업일자를 확인해 주세요.", 422);
    }
    return error("저장 여부를 확인할 수 없습니다.", 503);
  } catch {
    return error("저장 여부를 확인할 수 없습니다.", 503);
  }
}
