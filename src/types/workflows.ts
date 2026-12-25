export interface AddEpisodeParams {
  tenantId: string;
  groupId: string;
  episodeUuid: string;
  name: string;
  source: string;
  sourceDescription?: string;
  createdByKeyId?: string;
  authorizedByKeyId?: string;
  agentId?: string;
  content: string;
  referenceTime: string;
  saga?: string;
  sagaPreviousEpisodeUuid?: string;
  entityTypes?: Record<string, unknown>;
  edgeTypes?: Record<string, unknown>;
  replay?: boolean;
}

export type BuildCommunitiesParams = {
  tenantId: string;
  groupId: string;
};

export type ReembedGraphKind = "entities" | "edges" | "communities";

export type ReembedGraphParams = {
  tenantId: string;
  groupId: string;
  startKind?: ReembedGraphKind;
  startCursor?: string;
};

export interface WorkflowStepLike {
  do<T extends Rpc.Serializable<T>>(name: string, callback: () => Promise<T>): Promise<T>;
}
