/** 从模型文本中抠出 JSON，兼容代码块、前后废话、尾部逗号。 */
export function parseJsonFromText(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("模型返回为空");
  }

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? trimmed).trim();

  const attempts = [candidate, sliceObject(candidate), stripTrailingCommas(sliceObject(candidate))];

  let lastError: unknown;
  for (const item of attempts) {
    try {
      return JSON.parse(item);
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    `无法解析模型 JSON：${lastError instanceof Error ? lastError.message : "未知错误"}`,
  );
}

function sliceObject(text: string): string {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("输出中找不到 JSON 对象");
  }
  return text.slice(start, end + 1);
}

function stripTrailingCommas(text: string): string {
  return text.replace(/,\s*([}\]])/g, "$1");
}

export function formatZodIssues(error: { issues: { path: (string | number)[]; message: string }[] }): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("\n");
}
