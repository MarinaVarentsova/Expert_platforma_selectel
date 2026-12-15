import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanParticipation, contributions, fits } from "../lib/pilot-rules.js";
test("The library option is independent of earlier case study answers", () => {
  assert(contributions.includes("Библиотека экспертиз"));
  assert(!contributions.includes("Разбор практики"));
});
test("Education, writing and attestation preferences remain independent", () => {
  assert(contributions.includes("Вебинар") && contributions.includes("Статья"));
  const answers=cleanParticipation({
    goals:["pass","review","pass"],committee:["join","questions"],
    attestation:"  Оценочная экспертиза ",frequency:"Раз в квартал",
    terms:"Зависит от проекта", sro:true
  });
  assert.deepEqual(answers.goals,["pass","review"]);
  assert.deepEqual(answers.committee,["join","questions"]);
  assert.equal(answers.attestation,"Оценочная экспертиза");
  assert.equal(answers.frequency,"Раз в квартал");
  assert(!Object.hasOwn(answers,"sro"));
  assert.deepEqual(cleanParticipation({}).committee,[]);
});
test("Questionnaire options and free text are validated", () => {
  for (const input of [{goals:["bogus"]},{committee:["bogus"]},{frequency:"other"},{work:"x".repeat(801)},{terms:5}]){
    assert.throws(()=>cleanParticipation(input));
  }
});
test("Complex research is available independently of ordinary orders", () => {
  const p={accepts_requests:true,formats:["complex"],directions:["A"],user_id:"X",remote:true};
  const j={author_id:"Y",kind:"joint",directions:["A","B"]};
  assert(fits(p,j));
  assert(!fits(p,{...j,kind:"exam"}));
});
