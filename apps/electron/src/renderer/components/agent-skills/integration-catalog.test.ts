import { expect, test } from 'bun:test'
import { MCP_INTEGRATION_CATALOG, compareCatalogConnectionCards, matchesCatalogSearch, getCatalogServerNames, type CatalogCredentialIntegration } from './integration-catalog'

function credentialIntegration(id: string): CatalogCredentialIntegration {
  const integration = MCP_INTEGRATION_CATALOG.find((item) => item.id === id)
  if (!integration || integration.kind !== 'credential') throw new Error(`missing credential integration: ${id}`)
  return integration
}

test('Given the MCP connection catalog When listing search providers Then Brave and Tavily require only their API key with official console links', () => {
  const brave = credentialIntegration('brave-search-mcp')
  const tavily = credentialIntegration('tavily-search-mcp')

  expect(brave.entry).toEqual({
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@brave/brave-search-mcp-server', '--transport', 'stdio'],
    enabled: false,
  })
  expect(brave.credential).toMatchObject({
    envName: 'BRAVE_API_KEY',
    credentialStorageUrl: 'https://api.search.brave.com/',
    acquisitionUrl: 'https://api-dashboard.search.brave.com/app/keys',
  })

  expect(tavily.entry).toEqual({ type: 'http', url: 'https://mcp.tavily.com/mcp', enabled: false })
  expect(tavily.credential).toMatchObject({
    headerName: 'Authorization',
    valuePrefix: 'Bearer ',
    credentialStorageUrl: 'https://mcp.tavily.com/mcp',
    acquisitionUrl: 'https://app.tavily.com/home',
  })
})

test('搜索服务目录顺序固定为飞书、钉钉、企业微信、Tavily、Brave，再到其他集成', () => {
  const expected = ['feishu-cli', 'dingtalk-cli', 'wecom-cli', 'tavily-search-mcp', 'brave-search-mcp']
  const actual = [...MCP_INTEGRATION_CATALOG]
    .sort((left, right) => compareCatalogConnectionCards(
      { priority: left.priority, placement: left.placement, featured: left.featured, statusRank: 1 },
      { priority: right.priority, placement: right.placement, featured: right.featured, statusRank: 1 },
    ))
    .map((integration) => integration.id)

  expect(actual.slice(0, expected.length)).toEqual(expected)
})

test('Atomic Mail 使用单个邮箱的 API Key，目录中不保存密钥', () => {
  const mail = credentialIntegration('atomicmail-mcp')
  expect(mail.entry).toEqual({ type: 'http', url: 'https://mcp.atomicmail.ai/mcp', enabled: false })
  expect(mail.credential).toMatchObject({
    headerName: 'X-API-Key',
    credentialStorageUrl: 'https://mcp.atomicmail.ai/mcp',
    acquisitionUrl: 'https://dashboard.atomicmail.ai/',
  })
  expect(getCatalogServerNames().has('atomicmail')).toBe(true)
  for (const term of ['Atomic Mail', '邮箱', '邮件搜索', 'email', 'inbox']) {
    expect(matchesCatalogSearch(mail, term)).toBe(true)
  }
})
