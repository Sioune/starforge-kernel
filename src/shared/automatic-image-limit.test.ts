import assert from "node:assert/strict";
import { test } from "node:test";
import { automaticImageLimit, AUTOMATIC_IMAGE_LIMIT_KEY, parseAutomaticImageLimit } from "./automatic-image-limit.ts";
test("缺省四张，只接收有界整数，项目设置互不干扰", () => {
  assert.equal(automaticImageLimit(),4);
  for (const n of [1,2,4,5,6,12]) assert.equal(automaticImageLimit({[AUTOMATIC_IMAGE_LIMIT_KEY]:String(n)}),n);
  for (const value of [null,undefined,true,{},[],"",0,-1,1.5,13,Infinity,"无限"]) assert.equal(parseAutomaticImageLimit(value),undefined);
  const a={[AUTOMATIC_IMAGE_LIMIT_KEY]:"2"},b={[AUTOMATIC_IMAGE_LIMIT_KEY]:"6"};
  assert.equal(automaticImageLimit(a),2);assert.equal(automaticImageLimit(b),6);assert.deepEqual(a,{[AUTOMATIC_IMAGE_LIMIT_KEY]:"2"});
});
