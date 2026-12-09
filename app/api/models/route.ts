import { NextRequest, NextResponse } from 'next/server';
import { getGatewayCatalog, getModelCatalog } from '@/lib/model-catalog-server';
import { gatewayCredential } from '@/lib/ai-gateway-server';

// GET /api/models            - the models available for AI analysis
// GET /api/models?refresh=1  - bypass the caches and fetch both lists now
//
// { models, source, fetchedAt } describe the Claude list (from Anthropic);
// `gateway` is the same for other vendors' models (from Vercel AI Gateway), or
// null when this server has no gateway credential and so couldn't call them.
export async function GET(request: NextRequest) {
  const forceRefresh = request.nextUrl.searchParams.get('refresh') === '1';
  const [catalog, gateway] = await Promise.all([
    getModelCatalog({ forceRefresh }),
    gatewayCredential(request.headers) ? getGatewayCatalog({ forceRefresh }) : null,
  ]);
  return NextResponse.json({ ...catalog, gateway });
}
