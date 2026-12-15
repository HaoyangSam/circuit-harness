/**
 * 发布门禁：用 STRICT=1 重跑一遍完整测试链。
 *
 * 和 `npm test` 的唯一区别是「跳过的用例算失败」。
 * 开发机上没装 KiCad 时跑 `npm test` 会看到 3 组 SKIP 提示；
 * 发版前、CI 里必须跑 `npm run test:full`，它要求这三组真的跑过。
 */
import { spawnSync } from "node:child_process";

const r = spawnSync("npm", ["run", "test", "--silent"], {
  stdio: "inherit",
  shell: true,
  env: { ...process.env, STRICT: "1" },
});

if (r.error) {
  console.error("跑不起完整门禁：", r.error.message);
  process.exit(1);
}
process.exit(r.status ?? 1);
