/**
 * 模型卡片上的「充值入口」：按接口地址（baseUrl）推导出该服务商的充值/账单页。
 *
 * 只认官方域名。用户填的是自建或第三方中转地址时推不出可靠的充值页，
 * 这里返回空串，界面就不显示入口——宁可不显示，也不要把人送去一个猜出来的地址。
 * 未知主机不是错误：卡片照常显示余额、照常可用。
 *
 * 本机 curl 核对过（2026-12）：DeepSeek 的 `/top_up` 当时返回 429（限流，不是 404）；
 * 月之暗面的 `/console/pay` 会 301 到 platform.kimi.com 的同名页；智谱、阿里云费用中心、
 * 百炼控制台均返回 200/302 到登录页。OpenAI 与 Anthropic 的账单页是按其控制台
 * 现有路径写的，本轮没有联网核对，失效时只影响这两家的跳转。
 */
interface RechargeRoute {
  /** 域名或后缀（不带前导点）。 */
  domain: string
  url: string
  /** true = 该域名本身及其子域都算；false = 只有精确匹配的域名算。 */
  includeSubdomains: boolean
}

const RECHARGE_ROUTES: RechargeRoute[] = [
  // DeepSeek 开放平台「充值」页。
  { domain: 'deepseek.com', url: 'https://platform.deepseek.com/top_up', includeSubdomains: true },
  // 阿里云国际站（必须排在 aliyuncs.com 之前：它是后者的子域，先命中先返回）。
  {
    domain: 'dashscope-intl.aliyuncs.com',
    url: 'https://usercenter2-intl.aliyun.com/home',
    includeSubdomains: false,
  },
  // 阿里云国内站费用中心（余额/充值）：DashScope 与百炼 MaaS 工作区都走阿里云账号。
  { domain: 'aliyuncs.com', url: 'https://usercenter2.aliyun.com/home', includeSubdomains: true },
  // 智谱开放平台财务中心「充值」。
  {
    domain: 'bigmodel.cn',
    url: 'https://open.bigmodel.cn/finance-center/finance/pay',
    includeSubdomains: true,
  },
  // 月之暗面开放平台充值页（301 到 platform.kimi.com/console/pay）。
  { domain: 'moonshot.cn', url: 'https://platform.moonshot.cn/console/pay', includeSubdomains: true },
  { domain: 'kimi.com', url: 'https://platform.moonshot.cn/console/pay', includeSubdomains: true },
  {
    domain: 'openai.com',
    url: 'https://platform.openai.com/settings/organization/billing/overview',
    includeSubdomains: true,
  },
  {
    domain: 'anthropic.com',
    url: 'https://console.anthropic.com/settings/billing',
    includeSubdomains: true,
  },
]

/** 这个接口地址对应的充值/账单页；推导不出来时返回空串。 */
export function rechargeUrlFor(baseUrl: string): string {
  let host = ''
  try {
    host = new URL((baseUrl ?? '').trim()).hostname.toLowerCase()
  } catch {
    return ''
  }
  if (!host) return ''
  // 更具体的域名（dashscope-intl）排在前面，先命中先返回。
  for (const route of RECHARGE_ROUTES) {
    if (host === route.domain) return route.url
    if (route.includeSubdomains && host.endsWith(`.${route.domain}`)) return route.url
  }
  return ''
}
