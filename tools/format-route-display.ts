// HOK-3692: extracted from wavemill-status.sh inline `node --import tsx -e '...'`
// Reads env-var paths set by the caller and prints the route lifecycle display text.
import { formatRouteLifecycleDisplayTextFromPaths } from '../shared/lib/model-resolution-display.ts';

const text = formatRouteLifecycleDisplayTextFromPaths({
  planningResultPath: process.env.MODEL_RESOLUTION_DISPLAY_PLANNING_RESULT_PATH,
  initialRoutePath: process.env.MODEL_RESOLUTION_DISPLAY_INITIAL_ROUTE_PATH,
  postExpansionRoutePath: process.env.MODEL_RESOLUTION_DISPLAY_POST_EXPANSION_PATH,
  routingCompletePath: process.env.MODEL_RESOLUTION_DISPLAY_ROUTING_COMPLETE_PATH,
  phaseConfigPath: process.env.MODEL_RESOLUTION_DISPLAY_PHASE_CONFIG_PATH,
  routingJsonlPath: process.env.MODEL_RESOLUTION_DISPLAY_ROUTING_JSONL_PATH,
});
process.stdout.write(text);
