// Tests for src/renderer/season.js (and the website copy website/lib/season.mjs stays in sync with it).
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { seasonFor, greetingFor, yearName, TET } = require("../src/renderer/season.js");

let passed = 0;
let failed = 0;
const eq = (name, got, want) => {
  if (got === want) { passed += 1; console.log(`ok   - ${name}`); } else { failed += 1; console.log(`FAIL - ${name}  -> ${got} (want ${want})`); }
};
const on = (y, m, d) => seasonFor(new Date(y, m - 1, d, 12));

eq("30/11 normal", on(2026, 11, 30), "normal");
eq("1/12 Giáng sinh starts", on(2026, 12, 1), "xmas");
eq("25/12 still Giáng sinh", on(2026, 12, 25), "xmas");
eq("26/12 Tết Dương lịch starts", on(2026, 12, 26), "newyear");
eq("1/1 Tết Dương lịch", on(2027, 1, 1), "newyear");
eq("25/1/2027 last day of Tết Dương lịch (Tết late: 6/2)", on(2027, 1, 25), "newyear");
eq("26/1/2027 Tết Âm lịch starts", on(2027, 1, 26), "lunar");
eq("15/2/2027 = mùng 10, still Tết Âm lịch", on(2027, 2, 15), "lunar");
eq("16/2/2027 back to normal", on(2027, 2, 16), "normal");
// Early Tết: 2028 mùng 1 = 26/1 -> 20 tháng Chạp around 15/1 wins over Tết Dương lịch
eq("14/1/2028 still Tết Dương lịch", on(2028, 1, 14), "newyear");
eq("15/1/2028 Tết Âm lịch from 20 tháng Chạp", on(2028, 1, 15), "lunar");
eq("25/1/2028 Tết Âm lịch (wins over Tết Dương lịch)", on(2028, 1, 25), "lunar");
eq("4/2/2028 = mùng 10", on(2028, 2, 4), "lunar");
eq("5/2/2028 normal", on(2028, 2, 5), "normal");
eq("2031 (Tết 23/1): 12/1 Tết Âm lịch", on(2031, 1, 12), "lunar");
eq("summer normal", on(2027, 7, 1), "normal");
eq("year past the table: no Tết Âm lịch, 26/1 normal", on(2041, 1, 26), "normal");
eq("table covers 2026–2040", Object.keys(TET).length, 15);

eq("2026 = Bính Ngọ", yearName(2026), "Bính Ngọ");
eq("2027 = Đinh Mùi", yearName(2027), "Đinh Mùi");
eq("2028 = Mậu Thân", yearName(2028), "Mậu Thân");
eq("2024 = Giáp Thìn", yearName(2024), "Giáp Thìn");
eq("lunar greeting names the year", greetingFor("lunar", new Date(2027, 0, 30)), "Chúc mừng năm mới · Tết Đinh Mùi 2027");
eq("New Year greeting in December names the coming year", greetingFor("newyear", new Date(2026, 11, 28)), "Chúc mừng năm mới 2027");
eq("New Year greeting in January", greetingFor("newyear", new Date(2027, 0, 3)), "Chúc mừng năm mới 2027");
eq("Christmas greeting", greetingFor("xmas", new Date(2026, 11, 20)), "Giáng sinh an lành 2026");

// The website copy keeps the same table and rules.
const site = fs.readFileSync(path.join(__dirname, "../website/lib/season.mjs"), "utf8");
const block = (src) => (src.match(/const TET = \{[\s\S]*?\};/) || [""])[0].replace(/\s+/g, " ");
eq("website/lib/season.mjs has the same Tết table", block(site), block(fs.readFileSync(path.join(__dirname, "../src/renderer/season.js"), "utf8")));
eq("website copy uses the same 20 tháng Chạp rule", /mung1 - 11/.test(site) && /mung1 \+ 9/.test(site), true);

console.log(failed ? `\n${failed} FAILED, ${passed} passed` : `\nALL PASSED (${passed})`);
process.exit(failed ? 1 : 0);
