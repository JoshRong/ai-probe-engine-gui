import { createInterface } from "node:readline";
import { createProbeAssistant } from "./assistant.ts";

async function main() {
  const { session, project, dialogue } = await createProbeAssistant();
  let wroteText = false;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      process.stdout.write(event.assistantMessageEvent.delta);
      wroteText = true;
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      if (wroteText) process.stdout.write("\n");
      wroteText = false;
      if (event.message.stopReason === "error") {
        console.error(event.message.errorMessage || "模型请求失败。");
      }
    }
  });

  const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal,
    prompt: "你 > ",
  });
  input.on("SIGINT", () => {
    input.close();
    void session.abort().catch((error: unknown) => console.error(formatError(error)));
  });

  if (terminal) {
    console.log("探针引擎助手，输入 /help 查看项目绑定命令，输入 /exit 退出。");
    input.prompt();
  }
  try {
    // 每行处理结束后才开始下一轮，复用同一个会话保留对话上下文。
    for await (const line of input) {
      const prompt = line.trim();
      if (prompt === "/exit") break;
      if (prompt) {
        try {
          if (!(await dialogue.handleConfirmation(prompt)) && !(await project.handleCommand(prompt))) {
            await session.prompt(prompt);
            dialogue.showPending();
          }
        } catch (error) {
          if (wroteText) process.stdout.write("\n");
          wroteText = false;
          console.error(`本轮对话失败：${formatError(error)}`);
        } finally {
          for (const edit of dialogue.takeAppliedEdits()) {
            console.log(`${edit.path} (+${edit.added} -${edit.removed})\n${edit.lines.join("\n")}`);
          }
        }
      }
      if (terminal) input.prompt();
    }
  } finally {
    unsubscribe();
    session.dispose();
    input.close();
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

main().catch((error: unknown) => {
  console.error(formatError(error));
  process.exitCode = 1;
});
