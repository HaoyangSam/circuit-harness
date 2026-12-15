/** 清空上一轮的「未跑清单」，由 `npm test` 的 pretest 调用 */
import { resetSkips } from "./_gate.js";

resetSkips();
console.log("门禁：未跑清单已清空");
