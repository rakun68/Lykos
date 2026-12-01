// Tests build a flat `EngineContext`; Engine 1.6.1 stream functions take a `TranscriptContext`.
// This wraps a stream function so a test passes the flat form and Engine normalizes it.

import { normalizeContext } from "@lykos/ai";
import type { EngineContext, EngineModel, EngineSimpleStreamOptions, StreamSimpleFn } from "./google-cca/types.js";

export function plainContext(fn: StreamSimpleFn): (model: EngineModel, context: EngineContext, options?: EngineSimpleStreamOptions) => ReturnType<StreamSimpleFn> {
  return (model, context, options) => fn(model, normalizeContext(context), options);
}
