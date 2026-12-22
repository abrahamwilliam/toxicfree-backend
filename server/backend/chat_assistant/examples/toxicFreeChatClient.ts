// React Native example. Pass the access token returned by your existing /auth/login API.
const CHAT_API_URL = process.env.EXPO_PUBLIC_CHAT_API_URL ?? "http://localhost:8001";

type ChatResponse = {
  conversation_id: string;
  answer: string;
  sources: { name: string }[];
  model: string;
  usage: ChatQuota;
};

export type ChatQuota = {
  plan: "free" | "premium";
  isPremium: boolean;
  dailyQuestionCount: number;
  dailyQuestionLimit: number;
  questionsRemaining: number;
  resetsAt: string;
};

export async function sendToxicFreeMessage(
  accessToken: string,
  message: string,
  conversationId?: string,
): Promise<ChatResponse> {
  const response = await fetch(`${CHAT_API_URL}/api/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ message, conversation_id: conversationId }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    const detail = error.detail;
    throw new Error(
      detail?.code ?? detail?.message ?? detail ?? `Chat request failed: ${response.status}`,
    );
  }

  return response.json();
}


export async function getToxicFreeChatQuota(
  accessToken: string,
): Promise<ChatQuota> {
  const response = await fetch(`${CHAT_API_URL}/api/chat/quota`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.detail?.code ?? error.detail ?? `Quota request failed: ${response.status}`);
  }
  return response.json();
}
