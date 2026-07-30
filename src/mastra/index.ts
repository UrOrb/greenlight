import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { MastraStorageExporter, Observability, SensitiveDataFilter } from '@mastra/observability';

import { brandReviewer } from './agents/brand-reviewer';
import { concepter } from './agents/concepter';
import { publisher } from './agents/publisher';
import { checkBrandRulesTool } from './tools/check-brand-rules';
import { draftAssetTool } from './tools/draft-asset';
import { estimateSpendTool } from './tools/estimate-spend';
import { publishCampaignTool } from './tools/publish-campaign';
import { greenlightWorkflow } from './workflows/greenlight-workflow';

/**
 * Storage is required for approval to work at all: suspending a tool call
 * writes a snapshot, and resuming reads it back. Without a store you get
 * "snapshot not found" the moment the gate fires.
 */
export const mastra = new Mastra({
  agents: { concepter, brandReviewer, publisher },
  workflows: { greenlightWorkflow },
  tools: {
    check_brand_rules: checkBrandRulesTool,
    estimate_spend: estimateSpendTool,
    draft_asset: draftAssetTool,
    publish_campaign: publishCampaignTool,
  },
  storage: new LibSQLStore({
    id: 'greenlight-storage',
    url: process.env.TURSO_DATABASE_URL || 'file:./greenlight.db',
    authToken: process.env.TURSO_AUTH_TOKEN || undefined,
  }),
  observability: new Observability({
    configs: {
      default: {
        serviceName: 'greenlight',
        exporters: [new MastraStorageExporter()],
        spanOutputProcessors: [new SensitiveDataFilter()],
      },
    },
  }),
});
