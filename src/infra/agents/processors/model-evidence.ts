import type { ProcessInputStepArgs, ProcessLLMRequestArgs, ProcessLLMResponseArgs, Processor } from "@mastra/core/processors";
import { currentOperatorModelRun } from "../orchestrator/modelRun.ts";
import { readModelUsage, usageRecord } from "../orchestrator/modelUsage.ts";
import { describeModelPrompt, describeModelStep, describeProviderWire, type StepProfile } from "../orchestrator/requestProfile.ts";

const ATTEMPT = "gordonModelAttempt";

/** Observes the Mastra model-call boundary without changing prompts or tool permissions. */
export class GordonModelEvidenceProcessor implements Processor<"gordon-model-evidence"> {
  readonly id = "gordon-model-evidence";
  readonly name = "Gordon model usage, request profile and run budget";
  private readonly stepProfiles = new WeakMap<object, { runId: string; step: number; profile: StepProfile }>();

  constructor(private readonly role: string) {}

  processInputStep(args: ProcessInputStepArgs) {
    const run = currentOperatorModelRun();
    if (!run) return;
    // The pinned Mastra runner creates a separate processor runner for the
    // LLM request phase. The message list, not processor `state`, crosses it.
    this.stepProfiles.set(args.messageList, { runId: run.id, step: args.stepNumber, profile: describeModelStep(args) });
  }

  processLLMRequest(args: ProcessLLMRequestArgs) {
    const run = currentOperatorModelRun();
    if (!run) return;
    const observedStep = args.messageList ? this.stepProfiles.get(args.messageList) : undefined;
    const stepProfile = observedStep?.runId === run.id && observedStep.step === args.stepNumber ? observedStep.profile : undefined;
    const attempt = run.begin({ agent: this.role, model: args.model, apiProvider: args.apiProviderId,
      step: args.stepNumber, prompt: describeModelPrompt(args.prompt), stepProfile: stepProfile ?? {
        orderedTools: null, catalogDigest: null, settingsDigest: null, toolBytes: null, maxOutputTokens: null,
      } });
    args.state[ATTEMPT] = attempt.number;
    if (attempt.reason) args.abort(`Gordon model run refused (${attempt.reason})`, { retry: false });
  }

  processLLMResponse(args: ProcessLLMResponseArgs) {
    const run = currentOperatorModelRun();
    if (!run) return;
    const attempt = run.attempts.find(({ number }) => number === args.state[ATTEMPT]);
    if (!attempt) return;
    // At this hook the pinned runner's `steps` is prior steps, not this call.
    const finish = args.chunks.findLast(({ type }) => type === "step-finish") ??
      args.chunks.findLast(({ type }) => type === "finish");
    const payload = usageRecord(finish?.payload);
    const usage = readModelUsage(usageRecord(payload?.output)?.usage ?? payload?.usage ?? payload?.totalUsage);
    const metadata = usageRecord(args.chunks.find(({ type }) => type === "response-metadata")?.payload);
    run.settle(attempt, usage, describeProviderWire(args.request, args.rawResponse ?? metadata), args.fromCache);
  }
}
