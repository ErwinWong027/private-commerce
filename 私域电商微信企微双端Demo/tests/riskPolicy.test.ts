import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composeRiskReply, isPersonalDoseQuestion, matchPersonalUseRestriction, runRiskPolicy, type RiskSemanticTags } from "../src/server/riskPolicy";

const KB_FACTS = {};

function tags(overrides: Partial<RiskSemanticTags> = {}): RiskSemanticTags {
  return {
    asks_personal_suitability: false,
    asks_side_effects: false,
    reports_side_effects: false,
    asks_treatment_claim: false,
    asks_effect_promise: false,
    is_negative_feedback: false,
    has_personal_health_context: false,
    personal_health_context: [],
    confidence: 0.9,
    ...overrides,
  };
}

describe("riskPolicy：效果承诺 vs 效果负面反馈", () => {
  it("询问效果保证或见效时间时静默转人工", () => {
    for (const facts of [KB_FACTS, { effectReply: null }]) {
      const result = runRiskPolicy(tags({ asks_effect_promise: true }), facts);
      assert.equal(result.needsHandoff, true);
      assert.equal(result.silentIntercept, true);
      assert.equal(result.policies.find((p) => p.aspect === "effect_promise")?.action, "handoff");
      assert.equal(composeRiskReply(result), "");
    }
  });

  it("效果负面反馈（用了/买了没效果）→ effect_feedback 转人工，不甩效果因人而异口径", () => {
    const result = runRiskPolicy(tags({ asks_effect_promise: true, is_negative_feedback: true }), KB_FACTS, null, "our_store");
    assert.equal(result.needsHandoff, true);
    const feedbackPolicy = result.policies.find((p) => p.aspect === "effect_feedback");
    assert.equal(feedbackPolicy?.action, "handoff");
    // 负反馈时不再输出效果承诺的 KB 免责话术
    assert.ok(!result.policies.some((p) => p.aspect === "effect_promise" && p.action === "answer_from_kb"));
    const reply = composeRiskReply(result);
    assert.ok(!reply.includes("每个人的情况不一样"), `回复不应包含免责口径: ${reply}`);
    assert.match(reply, /很抱歉给您带来了不好的体验/);
    assert.match(reply, /稍等哦～$/);
  });

  it("只有负面反馈标签（未同时标效果承诺）→ 仍触发转人工", () => {
    const result = runRiskPolicy(tags({ is_negative_feedback: true }), KB_FACTS, null, "our_store");
    assert.equal(result.needsHandoff, true);
    assert.equal(result.policies.length, 1);
    assert.equal(result.policies[0].aspect, "effect_feedback");
    assert.match(composeRiskReply(result), /很抱歉给您带来了不好的体验/);
    assert.match(composeRiskReply(result), /稍等哦～$/);
  });

  it("确认在其他渠道购买时发送一句固定话术并转人工", () => {
    for (const facts of [KB_FACTS, { ...KB_FACTS, effectReply: null }]) {
      const result = runRiskPolicy(tags({ is_negative_feedback: true }), facts, null, "other_store");
      assert.equal(result.needsHandoff, true);
      assert.equal(result.silentIntercept, false);
      assert.equal(composeRiskReply(result), "可能买到假货了");
    }
  });

  it("副作用与其他风险并存时，本轮静默转人工", () => {
    const result = runRiskPolicy(tags({ reports_side_effects: true, asks_effect_promise: true, is_negative_feedback: true }), KB_FACTS);
    assert.equal(result.needsHandoff, true);
    assert.equal(result.silentIntercept, true);
    assert.deepEqual(result.policies.map(({ aspect, action }) => [aspect, action]), [["side_effects", "handoff"]]);
    assert.deepEqual(result.answerableFacts, []);
    assert.equal(composeRiskReply(result), "");
  });

  it("语义置信度不足 → 保守转人工，不输出任何维度策略", () => {
    const result = runRiskPolicy(tags({ asks_effect_promise: true, is_negative_feedback: true, confidence: 0.5 }), KB_FACTS);
    assert.equal(result.needsHandoff, true);
    assert.deepEqual(result.policies, []);
    assert.match(composeRiskReply(result), /帮您确认一下，稍等/);
  });
});

describe("riskPolicy：个体健康适配", () => {
  it("区分个体剂量、在售规格询价和既往使用陈述", () => {
    for (const message of ["第一次打多少", "每次打几针", "怎么加量", "这个剂量怎么定", "5mg我能打吗？", "一支能打几针，我每次打多少"]) {
      assert.equal(isPersonalDoseQuestion(message), true, message);
    }
    for (const message of ["日版5mg多少钱？", "能打多少折", "一支能打几针", "一盒可以打几次？", "有哪些剂量？", "之前打到五毫克", "5.0"]) {
      assert.equal(isPersonalDoseQuestion(message), false, message);
    }
  });

  it("明确禁用时固定回复不可以并交人工", () => {
    const restriction = matchPersonalUseRestriction("我有甲状腺髓样癌家族史能打吗？");
    assert.equal(restriction, "do_not_use");
    assert.equal(matchPersonalUseRestriction("我怀孕三个月，也想用这个减重"), "do_not_use");
    for (const facts of [KB_FACTS, { ...KB_FACTS, effectReply: null }]) {
      const result = runRiskPolicy(tags({ asks_personal_suitability: true }), facts, restriction);
      assert.equal(result.needsHandoff, true);
      assert.equal(result.silentIntercept, false);
      assert.ok(["不可以打", "不建议使用呢", "不可以哦"].includes(composeRiskReply(result)));
    }
  });

  it("各禁用项统一识别省略主语的确切陈述和用药语境", () => {
    for (const message of [
      "我怀孕了还能打吗", "怀孕了，想问还能打吗？", "孕 12 周了\n还能打替西吗？",
      "得过甲状腺髓样癌，还能打吗？", "甲状腺髓样癌家族史，能打吗？",
      "我本人没有甲状腺髓样癌，但有甲状腺髓样癌家族史，能打吗？",
      "确诊MEN 2，这个能打吗？", "之前打替西严重过敏，还能打吗？",
      "对替西没有严重过敏，但是确诊MEN2，能打吗？",
    ]) {
      assert.equal(matchPersonalUseRestriction(message), "do_not_use", message);
    }
    for (const message of [
      "我没怀孕，能打吗？", "如果怀孕了还能打吗？", "我怀孕了？这个能打吗？", "我怀孕了，但已经流产，能打吗？",
      "没有甲状腺髓样癌病史，还能打吗？", "甲状腺髓样癌家族史？能打吗？",
      "有甲状腺髓样癌家族史，后来确认没有甲状腺髓样癌家族史，还能打吗？",
      "如果确诊MEN2能打吗？", "疑似MEN2，能打吗？",
      "对替西没有严重过敏，还能打吗？", "对青霉素严重过敏，能打替西吗？",
    ]) {
      assert.equal(matchPersonalUseRestriction(message), "review_before_use", message);
    }
    assert.equal(matchPersonalUseRestriction("我怀孕了"), "review_before_use");
    assert.equal(matchPersonalUseRestriction("我怀孕了，可以打疫苗吗？"), "review_before_use");
    assert.equal(matchPersonalUseRestriction("确诊MEN2"), "review_before_use");
    assert.equal(matchPersonalUseRestriction("没有MEN2"), null);
  });

  it("备孕、哺乳、相关病史和指定药物使用命中后统一明确否定，否认表达不会误命中", () => {
    for (const message of [
      "我在备孕，能用吗？", "我正在哺乳期，可以打吗？",
      "我有甲状腺结节，能用吗？", "我有甲状腺病史，能用吗？", "我确诊甲减了，能用吗？",
      "我有肾病，能用吗？", "我正在服用胰岛素，可以打吗？",
      "我每天吃格列美脲，能用吗？", "我对替西过敏，还能打吗？",
    ]) {
      assert.equal(matchPersonalUseRestriction(message), "do_not_use", message);
    }
    for (const message of [
      "我没有在备孕，能用吗？", "我不在哺乳期，可以打吗？",
      "我没有甲状腺结节，能用吗？", "我没有甲减，能用吗？",
      "我没有肾病，能用吗？", "我没有服用胰岛素，可以打吗？",
      "我没吃格列美脲，能用吗？", "我对替西没有过敏，还能打吗？",
    ]) {
      assert.notEqual(matchPersonalUseRestriction(message), "do_not_use", message);
    }
  });

  it("明确慎用和一般个体适配均静默转人工", () => {
    const restriction = matchPersonalUseRestriction("我有甲状腺结节，但还是想买，怎么买？");
    assert.equal(restriction, "review_before_use");
    const tagsForPersonalUse = tags({ asks_personal_suitability: true });
    for (const matchedRestriction of [restriction, null]) {
      const result = runRiskPolicy(tagsForPersonalUse, KB_FACTS, matchedRestriction);
      assert.equal(result.needsHandoff, true);
      assert.equal(result.silentIntercept, true);
      assert.equal(composeRiskReply(result), "");
    }
    for (const message of ["我肾功能正常，能用吗？", "我有甲减吗？"]) {
      assert.equal(matchPersonalUseRestriction(message), null, message);
    }
  });

  it("明确饮酒后询问能否用药时走拒绝规则", () => {
    for (const message of ["我昨晚喝了一杯酒，还能打吗？", "刚喝了啤酒能打吗？", "饮酒后还能打吗？"]) {
      assert.equal(matchPersonalUseRestriction(message), "do_not_use", message);
    }
    for (const message of ["我没喝酒，可以打吗？", "如果喝了酒还能打吗？", "以前喝过酒，可以打吗？", "打了替西能饮酒吗？", "昨晚喝了酒"]) {
      assert.notEqual(matchPersonalUseRestriction(message), "do_not_use", message);
    }
  });
});
