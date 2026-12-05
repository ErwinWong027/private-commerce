import { PACKAGE_PHOTO_ASSETS, QUOTE_SHEET_ASSET } from "./imageAssets";
import { DEAL_STAGE_ORDER, type DealStage, type PresalesIntent } from "@/types";

// 客户明确索要包装图时，每轮随机发送一张参考图。
// 报价表在待核对之前发出，会话里已发过同一报价表时跳过。
export interface ImageTriggerInput {
  intent: PresalesIntent;
  subIntent: string | null | undefined;
  message?: string;
  sentMediaPaths: string[];
  stage: DealStage;
}

const PREPAYMENT_STAGES: DealStage[] = DEAL_STAGE_ORDER.slice(0, DEAL_STAGE_ORDER.indexOf("awaiting_review"));

export function selectTriggeredImageAsset({ intent, subIntent, message = "", sentMediaPaths, stage }: ImageTriggerInput): string | null {
  if (intent === "authenticity" && subIntent === "package_photo") {
    return PACKAGE_PHOTO_ASSETS[Math.floor(Math.random() * PACKAGE_PHOTO_ASSETS.length)];
  }
  if (!PREPAYMENT_STAGES.includes(stage)) return null;
  const asksForSpecifications = /规格|型号|剂量|多少毫克|几毫克|一盒几支|包装|版本|哪一款|怎么选/i.test(message);
  if ((intent === "pricing" || (intent === "version" && asksForSpecifications)
    || (intent === "fulfillment_payment" && subIntent === "purchase_process"))
    && !sentMediaPaths.includes(QUOTE_SHEET_ASSET)) {
    return QUOTE_SHEET_ASSET;
  }
  return null;
}
