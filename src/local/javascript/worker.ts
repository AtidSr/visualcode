import type { Limits, RawTrace } from "../trace";
import { runInstrumented } from "./runtime";

const scope = self as unknown as {
  onmessage: (event: MessageEvent<{ code: string; limits: Limits }>) => void;
  postMessage: (trace: RawTrace) => void;
};

scope.onmessage = ({ data }) => scope.postMessage(runInstrumented(data.code, data.limits));
