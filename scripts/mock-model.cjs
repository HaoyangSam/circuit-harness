// 本地假模型：OpenAI 兼容接口，用来在没有真实密钥时跑通
// 「需求澄清 → 生成 → 出图」整条链路（tests / 演示用，不参与构建）
const http = require("http");
const fs = require("fs");
const path = require("path");

const design = JSON.parse(fs.readFileSync(path.join("examples", "led-indicator.json"), "utf8"));

const INTAKE = {
  ready: false,
  questions: [
    {
      id: "power",
      question: "供电从哪来？",
      options: ["USB 5V", "锂电池 3.7V", "12V 适配器", "还不确定"],
    },
    {
      id: "rail",
      question: "板上需要几伏的电源？",
      options: ["只要 5V", "只要 3.3V", "5V 和 3.3V 都要", "还不确定"],
    },
    {
      id: "io",
      question: "需要哪些对外接口？",
      options: ["只要电源输入", "调试口（SWD/串口）", "USB 数据", "排针引出 IO"],
    },
  ],
};

const server = http.createServer((req, res) => {
  if (req.method !== "POST" || !req.url.startsWith("/v1/chat/completions")) {
    res.writeHead(404).end();
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const payload = JSON.parse(body || "{}");
    const system = (payload.messages || [])
      .filter((m) => m.role === "system")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    const userText = (payload.messages || [])
      .filter((m) => m.role === "user")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    // 第一轮给问卷；用户答过（第二轮）后直接认为信息够了，验证多轮收敛
    let content = JSON.stringify(design);
    if (system.includes("需求澄清助手")) {
      content = userText.includes("已经确认的信息")
        ? JSON.stringify({ ready: true, questions: [] })
        : JSON.stringify(INTAKE);
    }
    // 假 usage：按字符数粗估，用来验证 token 记账这条链路真的接通了
    const promptTokens = Math.round((system.length + userText.length) / 3);
    const completionTokens = Math.round(content.length / 3);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content } }],
        usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
      }),
    );
  });
});

const port = Number(process.env.MOCK_PORT || 5299);
server.listen(port, () => console.log(`mock model → http://localhost:${port}/v1`));
