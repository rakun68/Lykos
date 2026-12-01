// Engine types for the Cloud Code Assist provider and the other custom stream providers.
//
// Providers receive a `TranscriptContext`: the system prompt and tool
// declarations travel as system messages in the transcript. These providers
// speak APIs with one system prompt and one tool list, so each stream entry point
// flattens the transcript once with `flattenTranscript` and works on `EngineContext`.

import { getCurrentSystemPrompt, getCurrentTools } from "@lykos/ai";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Message,
  SystemMessage,
  TextContent,
  ThinkingContent,
  Tool,
  ToolCall,
} from "@lykos/ai";
import type { ModelRuntime } from "@lykos/coding-agent";

export type { AssistantMessage, AssistantMessageEvent, TextContent, ThinkingContent, ToolCall };

/** `ProviderConfigInput` (`registerProvider`'s second argument). */
export type ProviderConfigInput = Parameters<ModelRuntime["registerProvider"]>[1];
export type ExtensionOAuthConfig = NonNullable<ProviderConfigInput["oauth"]>;
export type OAuthLoginCallbacks = Parameters<ExtensionOAuthConfig["login"]>[0];
export type OAuthCredentials = Awaited<ReturnType<ExtensionOAuthConfig["login"]>>;

export type StreamSimpleFn = NonNullable<ProviderConfigInput["streamSimple"]>;
export type EngineModel = Parameters<StreamSimpleFn>[0];
/** What the engine hands a stream function: the transcript, prompt and tools inside it. */
export type EngineTranscript = Parameters<StreamSimpleFn>[1];
export type EngineSimpleStreamOptions = NonNullable<Parameters<StreamSimpleFn>[2]>;
export type EngineEventStream = ReturnType<StreamSimpleFn>;
/** A transcript message other than a system message. */
export type EngineMessage = Exclude<Message, SystemMessage>;
export type EngineTool = Tool;

/** The flattened request these providers build from: one prompt, one tool list, no system messages. */
export interface EngineContext {
  systemPrompt?: string;
  messages: EngineMessage[];
  tools?: EngineTool[];
}

/** Replays the transcript's system messages into one prompt and one tool list, and drops them from the messages. */
export function flattenTranscript(transcript: EngineTranscript): EngineContext {
  const systemPrompt = getCurrentSystemPrompt(transcript.messages);
  const tools = getCurrentTools(transcript.messages);
  return {
    ...(systemPrompt.length > 0 ? { systemPrompt } : {}),
    messages: transcript.messages.filter((m): m is EngineMessage => m.role !== "system"),
    ...(tools.length > 0 ? { tools } : {}),
  };
}

export type FetchLike = typeof globalThis.fetch;

/** The two providers that speak Cloud Code Assist. */
export type GoogleCcaProviderId = "google-antigravity" | "google-gemini-cli";
