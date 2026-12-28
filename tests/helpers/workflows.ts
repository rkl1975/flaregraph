import type {
  AddEpisodeParams,
  BuildCommunitiesParams,
  ReembedGraphParams,
  WorkflowStepLike,
} from "../../src/types/workflows";

export interface RecordedWorkflowStep {
  name: string;
  result: unknown;
}

export interface RecordingStepResult {
  step: WorkflowStepLike;
  stepNames: string[];
  steps: RecordedWorkflowStep[];
}

export interface RecordingStepOptions {
  simulateRpcErrorBoundary?: boolean;
}

/**
 * Creates a `WorkflowStepLike` runner that executes every step callback inline
 * and records the ordered list of step names (`stepNames`) and `{ name, result }` pairs (`steps`).
 */
export function createRecordingStep(options?: RecordingStepOptions): RecordingStepResult {
  const stepNames: string[] = [];
  const steps: RecordedWorkflowStep[] = [];
  const step: WorkflowStepLike = {
    async do<T extends Rpc.Serializable<T>>(name: string, callback: () => Promise<T>): Promise<T> {
      stepNames.push(name);
      let result: T;
      try {
        result = await callback();
      } catch (err) {
        if (options?.simulateRpcErrorBoundary && err instanceof Error) {
          const rpcErr = new Error(err.message);
          rpcErr.name = err.name;
          throw rpcErr;
        }
        throw err;
      }
      steps.push({ name, result });
      return result;
    },
  };
  return { step, stepNames, steps };
}

export interface RecordedWorkflowCall<TParams = unknown> {
  id: string;
  params: TParams | undefined;
}

export interface StubWorkflowOptions<TParams> {
  idPrefix?: string;
  onCreate?: (options?: { id?: string; params?: TParams }) => Promise<void> | void;
  getStatus?: (id: string) => Promise<{ status: string }> | { status: string };
  onRestart?: (id: string) => Promise<void> | void;
}

export interface StubWorkflowBinding<TParams> {
  workflow: Workflow<TParams>;
  calls: Array<RecordedWorkflowCall<TParams>>;
  restarts: string[];
  reset: () => void;
}

/**
 * Creates a deterministic in-memory Cloudflare `Workflow<TParams>` stub that records
 * every `create()` invocation and every instance `restart()` (by instance ID).
 */
function createStubWorkflow<TParams>(
  options: StubWorkflowOptions<TParams> = {},
): StubWorkflowBinding<TParams> {
  const idPrefix = options.idPrefix ?? "wf";
  const calls: Array<RecordedWorkflowCall<TParams>> = [];
  const restarts: string[] = [];
  let seq = 0;

  const workflow = {
    async create(createOptions?: { id?: string; params?: TParams }): Promise<WorkflowInstance> {
      seq += 1;
      const id = createOptions?.id ?? `${idPrefix}-${seq}`;
      if (options.onCreate) {
        await options.onCreate(createOptions);
      }
      calls.push({ id, params: createOptions?.params });
      return { id } as WorkflowInstance;
    },
    async get(id: string): Promise<WorkflowInstance> {
      return {
        id,
        async status() {
          if (options.getStatus) {
            return options.getStatus(id);
          }
          return { status: "running" };
        },
        async restart() {
          if (options.onRestart) {
            await options.onRestart(id);
          }
          restarts.push(id);
        },
      } as unknown as WorkflowInstance;
    },
  } as unknown as Workflow<TParams>;

  return {
    workflow,
    calls,
    restarts,
    reset: () => {
      calls.length = 0;
      restarts.length = 0;
      seq = 0;
    },
  };
}

export function createStubAddEpisodeWorkflow(
  options: StubWorkflowOptions<AddEpisodeParams> = {},
): StubWorkflowBinding<AddEpisodeParams> {
  return createStubWorkflow<AddEpisodeParams>({
    idPrefix: "wf-ep",
    ...options,
  });
}

export function createStubBuildCommunitiesWorkflow(
  options: StubWorkflowOptions<BuildCommunitiesParams> = {},
): StubWorkflowBinding<BuildCommunitiesParams> {
  return createStubWorkflow<BuildCommunitiesParams>({
    idPrefix: "wf-comm",
    ...options,
  });
}

export function createStubReembedGraphWorkflow(
  options: StubWorkflowOptions<ReembedGraphParams> = {},
): StubWorkflowBinding<ReembedGraphParams> {
  return createStubWorkflow<ReembedGraphParams>({
    idPrefix: "wf-reembed",
    ...options,
  });
}

export interface StubWorkflowBindings {
  addEpisode: StubWorkflowBinding<AddEpisodeParams>;
  buildCommunities: StubWorkflowBinding<BuildCommunitiesParams>;
  reembedGraph: StubWorkflowBinding<ReembedGraphParams>;
  envBindings: {
    ADD_EPISODE_WORKFLOW: Workflow<AddEpisodeParams>;
    BUILD_COMMUNITIES_WORKFLOW: Workflow<BuildCommunitiesParams>;
    REEMBED_GRAPH_WORKFLOW: Workflow<ReembedGraphParams>;
  };
  resetAll: () => void;
}

export function createStubWorkflowBindings(): StubWorkflowBindings {
  const addEpisode = createStubAddEpisodeWorkflow();
  const buildCommunities = createStubBuildCommunitiesWorkflow();
  const reembedGraph = createStubReembedGraphWorkflow();

  return {
    addEpisode,
    buildCommunities,
    reembedGraph,
    envBindings: {
      ADD_EPISODE_WORKFLOW: addEpisode.workflow,
      BUILD_COMMUNITIES_WORKFLOW: buildCommunities.workflow,
      REEMBED_GRAPH_WORKFLOW: reembedGraph.workflow,
    },
    resetAll: () => {
      addEpisode.reset();
      buildCommunities.reset();
      reembedGraph.reset();
    },
  };
}

export interface TestWorkflowEvent<TParams> {
  payload: TParams;
  timestamp: Date;
  instanceId: string;
  workflowName: string;
}

/**
 * Instantiates a WorkflowEntrypoint subclass with test bindings or method overrides
 * without running the Cloudflare runtime constructor.
 */
export function createWorkflowInstance<TWorkflow extends object>(
  workflowClass: { prototype: TWorkflow },
  overrides: Record<string, unknown>,
): TWorkflow {
  return Object.assign(Object.create(workflowClass.prototype) as TWorkflow, overrides);
}

/**
 * Invokes a WorkflowEntrypoint `run(event, step)` method with a pure `WorkflowStepLike`
 * runner, avoiding repeated `cloudflare:workers` `WorkflowStep` casts in test suites.
 */
export function runWorkflowEntrypoint<
  TParams,
  TResult,
  TEvent extends TestWorkflowEvent<TParams> = TestWorkflowEvent<TParams>,
>(
  workflow: { run: (event: TEvent, step: never) => Promise<TResult> },
  event: TestWorkflowEvent<TParams>,
  step: WorkflowStepLike,
): Promise<TResult> {
  return workflow.run(event as TEvent, step as never);
}
