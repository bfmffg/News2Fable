import { NextResponse } from "next/server";
import { getLlmPublicStatus } from "@/lib/llm";
import { getLocalModelStatus } from "@/lib/llama";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({
    llm: getLlmPublicStatus(),
    localModel: getLocalModelStatus(),
  });
}
