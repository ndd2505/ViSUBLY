// Seasonal logo + launch screen (approved 2026-12-05). The website keeps the same table and rules in
// website/lib/season.mjs (scripts/test-season.js and website/tests check both).
//   Giáng sinh      1/12 → 25/12
//   Tết Dương lịch  26/12 → 25/1
//   Tết Âm lịch     26/1, or 20 tháng Chạp when that is earlier (it wins over Tết Dương lịch), → mùng 10 tháng Giêng
//   otherwise the normal logo.
(function (root) {
  "use strict";
  // Mùng 1 Tết in Vietnam (month 1-12, day). Extend the table when it runs out: years past it get no Tết Âm lịch.
  const TET = {
    2026: [2, 17], 2027: [2, 6], 2028: [1, 26], 2029: [2, 13], 2030: [2, 3], 2031: [1, 23], 2032: [2, 11],
    2033: [1, 31], 2034: [2, 19], 2035: [2, 8], 2036: [1, 28], 2037: [2, 15], 2038: [2, 4], 2039: [1, 24], 2040: [2, 12]
  };
  const DAY = 86400000;
  const dayOf = (y, m, d) => Date.UTC(y, m - 1, d) / DAY;

  /** "xmas" | "newyear" | "lunar" | "normal" for a local date. */
  function seasonFor(date) {
    const now = date instanceof Date ? date : new Date();
    const y = now.getFullYear();
    const m = now.getMonth() + 1;
    const d = now.getDate();
    const today = dayOf(y, m, d);
    const tet = TET[y];
    if (tet) {
      const mung1 = dayOf(y, tet[0], tet[1]);
      // 20 tháng Chạp is 10 or 11 days before mùng 1 (Chạp has 29 or 30 days): 11 keeps the start on or before it.
      const start = Math.min(dayOf(y, 1, 26), mung1 - 11);
      const end = mung1 + 9; // mùng 10
      if (today >= start && today <= end) return "lunar";
    }
    if (m === 12 && d <= 25) return "xmas";
    if ((m === 12 && d >= 26) || (m === 1 && d <= 25)) return "newyear";
    return "normal";
  }


  const CAN = ["Giáp", "Ất", "Bính", "Đinh", "Mậu", "Kỷ", "Canh", "Tân", "Nhâm", "Quý"];
  const CHI = ["Tý", "Sửu", "Dần", "Mão", "Thìn", "Tỵ", "Ngọ", "Mùi", "Thân", "Dậu", "Tuất", "Hợi"];
  /** Can Chi of the lunar year whose Tết falls in calendar year y (2027 → "Đinh Mùi"). */
  function yearName(y) {
    return CAN[(((y + 6) % 10) + 10) % 10] + " " + CHI[(((y + 8) % 12) + 12) % 12];
  }

  /** Launch-screen greeting with the year: "Giáng sinh an lành 2026", "Chúc mừng năm mới 2027", "… · Tết Đinh Mùi 2027". */
  function greetingFor(season, date) {
    const now = date instanceof Date ? date : new Date();
    const y = now.getFullYear();
    if (season === "xmas") return "Giáng sinh an lành " + y;
    if (season === "newyear") return "Chúc mừng năm mới " + (now.getMonth() === 11 ? y + 1 : y);
    if (season === "lunar") { const ly = now.getMonth() >= 10 ? y + 1 : y; return "Chúc mừng năm mới · Tết " + yearName(ly) + " " + ly; }
    return "";
  }

  const api = { seasonFor, greetingFor, yearName, TET };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.visublySeason = api;
})(typeof window !== "undefined" ? window : globalThis);
