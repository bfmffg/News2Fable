export type ApiErrorPayload = {
  error: string;
  code?: string;
  detail?: string;
  hint?: string;
};

/** 服务端会把错误分类（模型输出不合法 / 后端不可用 / 输入错误），这里保留下来给界面用。 */
export class ApiError extends Error {
  readonly code: string;
  readonly detail?: string;
  readonly hint?: string;
  readonly status: number;

  constructor(payload: ApiErrorPayload, status: number) {
    super(payload.error);
    this.name = "ApiError";
    this.code = payload.code ?? "UNKNOWN";
    this.detail = payload.detail;
    this.hint = payload.hint;
    this.status = status;
  }
}

async function toApiError(response: Response): Promise<ApiError> {
  try {
    const data = (await response.json()) as ApiErrorPayload;
    return new ApiError({ ...data, error: data.error || `请求失败（${response.status}）` }, response.status);
  } catch {
    return new ApiError({ error: `请求失败（${response.status}）` }, response.status);
  }
}

export async function postJson<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw await toApiError(response);
  }
  return (await response.json()) as T;
}

export async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) {
    throw await toApiError(response);
  }
  return (await response.json()) as T;
}
