export { connectSearch, searchServer, modelView } from './mcp.ts'
export { createOfflineSearch, type SearchService, type SearchSession } from './service.ts'
export { fakeProvider, personalProvider, type Provider, type Fixture, type FakeOptions, type PersonalMaterial, type Sent } from './providers.ts'
export { deepseekProvider, deepseekSearchUrl, type DeepseekOptions } from './deepseek.ts'
export { actions, SearchError } from './contract.ts'
export type {
  Grant, Source, Scope, HostMeta, Search, Read, Estimate, SearchResult, Hit, ReadResult, Attempt, ErrorCode,
} from './contract.ts'
export type { Limits, Price, Usage } from './ledger.ts'
