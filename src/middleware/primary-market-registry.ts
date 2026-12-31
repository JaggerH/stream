/**
 * Primary Market Canonical Investor Registry (14 Overseas + 10 China CVCs/VCs)
 * and Cross-Lingual Company Name Normalizer.
 *
 * Clean-room, zero-credential domain model for tracking primary-market investments
 * across US/global tech giants, top VCs, and China tech CVCs/VCs.
 */

export type InvestorRegion = 'overseas' | 'china'
export type InvestorCategory = 'big_tech_cvc' | 'top_vc'

export interface InvestorSpec {
  slug: string
  name: string
  shortName: string
  nameEn: string
  region: InvestorRegion
  category: InvestorCategory
  vehicles: readonly string[]
  aliases: readonly string[]
  secCik?: string
  has13f?: boolean
  hasXbrl?: boolean
  hkexStockCode?: string
  hkexStockId?: string
  portfolioUrl?: string
  rssUrl?: string
}

export const PRIMARY_MARKET_INVESTORS: readonly InvestorSpec[] = [
  // ── Overseas Tech Giants (6) ────────────────────────────────────────────────
  {
    slug: 'nvidia',
    name: 'NVIDIA（含 NVentures）',
    shortName: 'NVIDIA',
    nameEn: 'NVIDIA / NVentures',
    region: 'overseas',
    category: 'big_tech_cvc',
    vehicles: ['Nvidia Corp', 'NVentures'],
    aliases: ['nvidia', 'nventures', 'nvidia corp', '英伟达'],
    secCik: '0001045810',
    has13f: true,
    hasXbrl: true,
    portfolioUrl:
      'https://www.nvidia.com/content/dam/en-zz/nvidiaweb/startups/nventures/portfolio/companies.json',
    rssUrl: 'https://nvidianews.nvidia.com/releases.xml',
  },
  {
    slug: 'microsoft',
    name: 'Microsoft（含 M12）',
    shortName: 'Microsoft',
    nameEn: 'Microsoft / M12',
    region: 'overseas',
    category: 'big_tech_cvc',
    vehicles: ['Microsoft Corp', "M12 (Microsoft's Venture Fund)"],
    aliases: ['microsoft', 'm12', 'microsoft corp', '微软'],
    secCik: '0000789019',
    hasXbrl: true,
    portfolioUrl: 'https://m12.vc/wp-json/wp/v2/portfolio?per_page=100',
    rssUrl: 'https://blogs.microsoft.com/feed/',
  },
  {
    slug: 'alphabet',
    name: 'Alphabet（GV / CapitalG）',
    shortName: 'Alphabet',
    nameEn: 'Alphabet / Google / GV / CapitalG',
    region: 'overseas',
    category: 'big_tech_cvc',
    vehicles: ['Alphabet / Google', 'GV (Google Ventures)', 'CapitalG'],
    aliases: ['alphabet', 'google', 'gv', 'google ventures', 'capitalg', '谷歌'],
    secCik: '0001652044',
    has13f: true,
    hasXbrl: true,
    portfolioUrl: 'https://www.gv.com/portfolio/',
  },
  {
    slug: 'amazon',
    name: 'Amazon（AWS / 产业基金）',
    shortName: 'Amazon',
    nameEn: 'Amazon / AWS / Climate Pledge & Industrial Innovation Fund',
    region: 'overseas',
    category: 'big_tech_cvc',
    vehicles: [
      'Amazon.com, Inc.',
      'Amazon Industrial Innovation Fund',
      'Climate Pledge Fund',
      'Alexa Fund',
    ],
    aliases: ['amazon', 'aws', 'amazon industrial innovation fund', 'alexa fund', '亚马逊'],
    secCik: '0001018724',
    has13f: true,
    hasXbrl: true,
    portfolioUrl: 'https://www.aboutamazon.com/news/aws',
  },
  {
    slug: 'meta',
    name: 'Meta Platforms',
    shortName: 'Meta',
    nameEn: 'Meta Platforms',
    region: 'overseas',
    category: 'big_tech_cvc',
    vehicles: ['Meta Platforms, Inc.'],
    aliases: ['meta', 'meta platforms', 'facebook'],
    secCik: '0001326801',
    hasXbrl: true,
    rssUrl: 'https://about.fb.com/news/feed/',
  },
  {
    slug: 'softbank',
    name: 'SoftBank（含 Vision Fund）',
    shortName: 'SoftBank',
    nameEn: 'SoftBank Group / Vision Fund',
    region: 'overseas',
    category: 'big_tech_cvc',
    vehicles: ['SoftBank Group Corp.', 'SoftBank Vision Fund 1 & 2'],
    aliases: ['softbank', 'softbank group', 'vision fund', '软银', '软银愿景基金'],
    secCik: '0001065521',
    portfolioUrl: 'https://group.softbank/en/news/press',
  },

  // ── Overseas Top VCs (8) ────────────────────────────────────────────────────
  {
    slug: 'a16z',
    name: 'a16z（Andreessen Horowitz）',
    shortName: 'a16z',
    nameEn: 'Andreessen Horowitz (a16z)',
    region: 'overseas',
    category: 'top_vc',
    vehicles: [
      'Andreessen Horowitz (a16z)',
      'a16z Speedrun',
      'a16z Bio + Health',
      'a16z American Dynamism',
      'a16z Crypto',
    ],
    aliases: ['a16z', 'andreessen horowitz', 'ah capital'],
    secCik: '0001491082',
    portfolioUrl: 'https://a16z.com/portfolio/',
    rssUrl: 'https://www.a16z.news/feed',
  },
  {
    slug: 'sequoia',
    name: 'Sequoia Capital（红杉美国）',
    shortName: 'Sequoia',
    nameEn: 'Sequoia Capital',
    region: 'overseas',
    category: 'top_vc',
    vehicles: ['Sequoia Capital'],
    aliases: ['sequoia', 'sequoia capital', '红杉美国', '红杉资本美国'],
    secCik: '0001179929',
    portfolioUrl: 'https://www.sequoiacap.com/our-companies/',
    rssUrl: 'https://www.sequoiacap.com/feed',
  },
  {
    slug: 'thrive',
    name: 'Thrive Capital',
    shortName: 'Thrive',
    nameEn: 'Thrive Capital',
    region: 'overseas',
    category: 'top_vc',
    vehicles: ['Thrive Capital'],
    aliases: ['thrive', 'thrive capital', 'thrive capital management'],
    // Verified active SEC 13F-HR filer CIK for Thrive Capital Management, LLC
    secCik: '0001765681',
    has13f: true,
    portfolioUrl: 'https://thrivecap.com/',
  },
  {
    slug: 'founders_fund',
    name: 'Founders Fund',
    shortName: 'Founders Fund',
    nameEn: 'Founders Fund',
    region: 'overseas',
    category: 'top_vc',
    vehicles: ['Founders Fund'],
    aliases: ['founders fund', 'founders_fund'],
    secCik: '0001479497',
    portfolioUrl: 'https://foundersfund.com/wp-json/wp/v2/company?per_page=100',
  },
  {
    slug: 'benchmark',
    name: 'Benchmark',
    shortName: 'Benchmark',
    nameEn: 'Benchmark',
    region: 'overseas',
    category: 'top_vc',
    vehicles: ['Benchmark Capital'],
    aliases: ['benchmark', 'benchmark capital'],
    secCik: '0001167554',
    portfolioUrl: 'https://www.benchmark.com/',
  },
  {
    slug: 'coatue',
    name: 'Coatue Management',
    shortName: 'Coatue',
    nameEn: 'Coatue Management',
    region: 'overseas',
    category: 'top_vc',
    vehicles: ['Coatue Management (Venture / Growth / Public)'],
    aliases: ['coatue', 'coatue management'],
    secCik: '0001135730',
    has13f: true,
    portfolioUrl: 'https://www.coatue.com/insights',
  },
  {
    slug: 'lightspeed',
    name: 'Lightspeed Venture Partners',
    shortName: 'Lightspeed',
    nameEn: 'Lightspeed Venture Partners',
    region: 'overseas',
    category: 'top_vc',
    vehicles: ['Lightspeed Venture Partners'],
    aliases: ['lightspeed', 'lightspeed venture partners', 'lsvp', '光速光合', '光速创投'],
    secCik: '0001483033',
    portfolioUrl: 'https://lsvp.com/companies/',
  },
  {
    slug: 'tiger_global',
    name: 'Tiger Global',
    shortName: 'Tiger Global',
    nameEn: 'Tiger Global Management',
    region: 'overseas',
    category: 'top_vc',
    vehicles: ['Tiger Global Private Investment Partners', 'Tiger Global Management'],
    aliases: ['tiger global', 'tiger_global', 'tiger global management', '老虎环球'],
    secCik: '0001167483',
    has13f: true,
    portfolioUrl: 'https://www.tigerglobal.com/',
  },

  // ── China Domestic Tech CVCs (6) ────────────────────────────────────────────
  {
    slug: 'ant_group',
    name: '蚂蚁集团 / 蚂蚁战投',
    shortName: '蚂蚁集团',
    nameEn: 'Ant Group',
    region: 'china',
    category: 'big_tech_cvc',
    vehicles: ['蚂蚁集团', '蚂蚁战投', 'Ant Group'],
    aliases: ['蚂蚁集团', '蚂蚁战投', '蚂蚁金服', '蚂蚁', 'ant group', 'ant_group'],
  },
  {
    slug: 'alibaba',
    name: '阿里巴巴 / 阿里战投',
    shortName: '阿里巴巴',
    nameEn: 'Alibaba Group',
    region: 'china',
    category: 'big_tech_cvc',
    vehicles: ['阿里巴巴', '阿里战投', '阿里云', 'Alibaba Group'],
    aliases: ['阿里巴巴', '阿里战投', '阿里集团', '阿里云', '阿里', 'alibaba', 'alibaba group'],
    hkexStockCode: '09988',
    hkexStockId: '1000015694',
  },
  {
    slug: 'tencent',
    name: '腾讯投资 / 腾讯',
    shortName: '腾讯投资',
    nameEn: 'Tencent Investment',
    region: 'china',
    category: 'big_tech_cvc',
    vehicles: ['腾讯投资', '腾讯', 'Tencent Holdings'],
    aliases: ['腾讯投资', '腾讯战投', '腾讯产业共赢基金', '腾讯', 'tencent', 'tencent holdings'],
    hkexStockCode: '00700',
    hkexStockId: '7609',
  },
  {
    slug: 'bytedance',
    name: '字节跳动',
    shortName: '字节跳动',
    nameEn: 'ByteDance',
    region: 'china',
    category: 'big_tech_cvc',
    vehicles: ['字节跳动', '字节战投', '量子跃动', 'ByteDance'],
    aliases: ['字节跳动', '字节战投', '字节', '量子跃动', 'bytedance'],
  },
  {
    slug: 'meituan',
    name: '美团 / 美团龙珠',
    shortName: '美团',
    nameEn: 'Meituan / Dragonball Capital',
    region: 'china',
    category: 'big_tech_cvc',
    vehicles: ['美团战投', '美团龙珠', '美团', 'Meituan'],
    aliases: ['美团龙珠', '美团战投', '美团', '龙珠资本', 'meituan', 'dragonball capital'],
    hkexStockCode: '03690',
    hkexStockId: '198419',
  },
  {
    slug: 'baidu',
    name: '百度风投 / 百度',
    shortName: '百度风投',
    nameEn: 'Baidu / Baidu Ventures',
    region: 'china',
    category: 'big_tech_cvc',
    vehicles: ['百度风投 (BV)', '百度战投', '百度', 'Baidu Ventures'],
    aliases: ['百度风投', '百度战投', '百度资本', '百度', 'baidu ventures', 'baidu'],
    hkexStockCode: '09888',
    hkexStockId: '1000086901',
  },

  // ── China Domestic Top VCs (4) ──────────────────────────────────────────────
  {
    slug: 'hongshan',
    name: '红杉中国（HongShan）',
    shortName: '红杉中国',
    nameEn: 'HongShan (Sequoia China)',
    region: 'china',
    category: 'top_vc',
    vehicles: ['红杉中国', '红杉中国种子基金', 'HongShan'],
    aliases: ['红杉中国', '红杉资本中国', '红杉中国种子基金', 'hongshan', 'sequoia china'],
  },
  {
    slug: 'hillhouse',
    name: '高瓴（GL Ventures / Hillhouse）',
    shortName: '高瓴',
    nameEn: 'Hillhouse / GL Ventures',
    region: 'china',
    category: 'top_vc',
    vehicles: ['高瓴创投', '高瓴资本', 'GL Ventures', 'Hillhouse'],
    aliases: ['高瓴创投', '高瓴资本', '高瓴', 'gl ventures', 'hillhouse'],
  },
  {
    slug: 'qiming',
    name: '启明创投',
    shortName: '启明创投',
    nameEn: 'Qiming Venture Partners',
    region: 'china',
    category: 'top_vc',
    vehicles: ['启明创投', 'Qiming Venture Partners'],
    aliases: ['启明创投', '启明', 'qiming', 'qiming venture partners'],
  },
  {
    slug: 'source_code',
    name: '源码资本',
    shortName: '源码资本',
    nameEn: 'Source Code Capital',
    region: 'china',
    category: 'top_vc',
    vehicles: ['源码资本', '源码一粟', 'Source Code Capital'],
    aliases: ['源码资本', '源码一粟', '源码', 'source code capital', 'source_code'],
  },
] as const

export const INVESTOR_BY_SLUG: ReadonlyMap<string, InvestorSpec> = new Map(
  PRIMARY_MARKET_INVESTORS.map((inv) => [inv.slug, inv]),
)

export const OVERSEAS_INVESTOR_SLUGS: readonly string[] = PRIMARY_MARKET_INVESTORS.filter(
  (i) => i.region === 'overseas',
).map((i) => i.slug)

export const CHINA_INVESTOR_SLUGS: readonly string[] = PRIMARY_MARKET_INVESTORS.filter(
  (i) => i.region === 'china',
).map((i) => i.slug)

// ── Cross-Lingual Company Alias Table ───────────────────────────────────────────

export interface CompanyAliasEntry {
  norm: string
  display: string
  aliases: readonly string[]
}

export const CANONICAL_COMPANY_ALIASES: readonly CompanyAliasEntry[] = [
  // Global AI / Frontier / Infra Giants
  { norm: 'openai', display: 'OpenAI', aliases: ['openai', 'open ai', 'openai lp', 'openai global', 'openai opco'] },
  { norm: 'anthropic', display: 'Anthropic', aliases: ['anthropic', 'anthropic pbc'] },
  { norm: 'spacex', display: 'SpaceX', aliases: ['spacex', 'space exploration technologies', 'space exploration'] },
  { norm: 'xai', display: 'xAI', aliases: ['xai', 'x ai', 'xai corp', 'xai holdings'] },
  { norm: 'scale_ai', display: 'Scale AI', aliases: ['scale ai', 'scaleai', 'scale'] },
  { norm: 'databricks', display: 'Databricks', aliases: ['databricks'] },
  { norm: 'stripe', display: 'Stripe', aliases: ['stripe'] },
  {
    norm: 'physical_intelligence',
    display: 'Physical Intelligence',
    aliases: ['physical intelligence', 'physicalintelligence', 'pi', 'π', 'π0'],
  },
  { norm: 'anduril', display: 'Anduril', aliases: ['anduril', 'anduril industries'] },
  { norm: 'coreweave', display: 'CoreWeave', aliases: ['coreweave'] },
  { norm: 'figure_ai', display: 'Figure AI', aliases: ['figure ai', 'figureai', 'figure'] },
  { norm: 'cursor', display: 'Cursor', aliases: ['cursor', 'anysphere', 'cursor anysphere'] },
  { norm: 'mistral_ai', display: 'Mistral AI', aliases: ['mistral', 'mistral ai', 'mistralai'] },
  { norm: 'skild_ai', display: 'Skild AI', aliases: ['skild', 'skild ai', 'skildai'] },
  { norm: 'harvey', display: 'Harvey', aliases: ['harvey', 'harvey ai', 'counsel ai'] },
  { norm: 'abridge', display: 'Abridge', aliases: ['abridge', 'abridge ai'] },
  { norm: 'openevidence', display: 'OpenEvidence', aliases: ['openevidence', 'open evidence'] },
  { norm: 'sierra', display: 'Sierra', aliases: ['sierra', 'sierra technologies'] },
  { norm: 'elevenlabs', display: 'ElevenLabs', aliases: ['elevenlabs', 'eleven labs'] },
  { norm: 'wayve', display: 'Wayve', aliases: ['wayve', 'wayve technologies'] },
  { norm: 'waymo', display: 'Waymo', aliases: ['waymo'] },
  {
    norm: 'commonwealth_fusion_systems',
    display: 'Commonwealth Fusion Systems',
    aliases: ['commonwealth fusion systems', 'commonwealth fusion', 'cfs'],
  },
  {
    norm: 'safe_superintelligence',
    display: 'Safe Superintelligence (SSI)',
    aliases: ['safe superintelligence', 'safesuperintelligence', 'ssi'],
  },
  {
    norm: 'thinking_machines_lab',
    display: 'Thinking Machines Lab',
    aliases: ['thinking machines lab', 'thinking machines'],
  },
  { norm: 'castelion', display: 'Castelion', aliases: ['castelion'] },
  { norm: 'revolut', display: 'Revolut', aliases: ['revolut'] },
  { norm: 'lovable', display: 'Lovable', aliases: ['lovable'] },
  { norm: 'base_power', display: 'Base Power', aliases: ['base power', 'basepower'] },
  { norm: 'fireworks_ai', display: 'Fireworks AI', aliases: ['fireworks', 'fireworks ai', 'fireworksai'] },
  { norm: 'glean', display: 'Glean', aliases: ['glean', 'glean technologies'] },
  { norm: 'nous_research', display: 'Nous Research', aliases: ['nous research', 'nousresearch'] },
  { norm: 'isomorphic_labs', display: 'Isomorphic Labs', aliases: ['isomorphic', 'isomorphic labs'] },
  { norm: 'cognition', display: 'Cognition (Devin)', aliases: ['cognition', 'cognition ai', 'cognition labs', 'devin'] },
  { norm: 'ramp', display: 'Ramp', aliases: ['ramp', 'ramp business'] },
  { norm: 'crusoe', display: 'Crusoe', aliases: ['crusoe', 'crusoe energy'] },
  { norm: 'mercor', display: 'Mercor', aliases: ['mercor'] },
  { norm: 'world_labs', display: 'World Labs', aliases: ['world labs', 'worldlabs'] },
  { norm: 'periodic_labs', display: 'Periodic Labs', aliases: ['periodic', 'periodic labs', 'periodiclabs'] },
  { norm: 'perplexity', display: 'Perplexity AI', aliases: ['perplexity', 'perplexity ai'] },
  { norm: 'cohere', display: 'Cohere', aliases: ['cohere', 'cohere for ai'] },
  { norm: 'runway', display: 'Runway ML', aliases: ['runway', 'runway ml', 'runwayml'] },
  { norm: 'nebius', display: 'Nebius Group', aliases: ['nebius', 'nebius group'] },
  { norm: 'coherent', display: 'Coherent Corp', aliases: ['coherent', 'coherent corp'] },
  { norm: 'lumentum', display: 'Lumentum Holdings', aliases: ['lumentum', 'lumentum holdings'] },
  { norm: 'intel', display: 'Intel Corp', aliases: ['intel', 'intel corp', 'intel corporation'] },
  { norm: 'synopsys', display: 'Synopsys', aliases: ['synopsys'] },
  { norm: 'cerebras', display: 'Cerebras Systems', aliases: ['cerebras', 'cerebras systems'] },
  { norm: 'groq', display: 'Groq', aliases: ['groq'] },
  { norm: 'zipline', display: 'Zipline', aliases: ['zipline', 'zipline international'] },
  { norm: 'embo', display: 'Embo', aliases: ['embo'] },

  // China Frontier AI / Robotics / Embodied Intelligence Entities
  {
    norm: 'robbyant',
    display: 'Robbyant (灵波科技)',
    aliases: ['robbyant', '灵波科技', '蚂蚁灵波', '蚂蚁灵波科技', '上海蚂蚁灵波科技', '灵波'],
  },
  {
    norm: 'unitree',
    display: 'Unitree (宇树科技)',
    aliases: ['unitree', 'unitree robotics', '宇树科技', '宇树', '杭州宇树科技'],
  },
  {
    norm: 'zhipu_ai',
    display: 'Zhipu AI (智谱AI)',
    aliases: ['zhipu', 'zhipu ai', 'zhipuai', '智谱ai', '智谱', '智谱华章', '北京智谱华章'],
  },
  {
    norm: 'moonshot_ai',
    display: 'Moonshot AI (月之暗面)',
    aliases: ['moonshot', 'moonshot ai', 'moonshotai', '月之暗面', 'kimi', '北京月之暗面'],
  },
  {
    norm: 'minimax',
    display: 'MiniMax (稀宇科技)',
    aliases: ['minimax', '稀宇科技', '稀宇极智', '上海稀宇科技'],
  },
  {
    norm: 'stepfun',
    display: 'StepFun (阶跃星辰)',
    aliases: ['stepfun', 'step fun', '阶跃星辰', '上海阶跃星辰'],
  },
  {
    norm: 'galbot',
    display: 'Galbot (银河通用)',
    aliases: ['galbot', '银河通用', '银河通用机器人', '北京银河通用'],
  },
  {
    norm: 'agibot',
    display: 'Agibot (智元机器人)',
    aliases: ['agibot', '智元机器人', '智元', '上海智元新创'],
  },
  {
    norm: 'baichuan',
    display: 'Baichuan (百川智能)',
    aliases: ['baichuan', 'baichuan ai', '百川智能', '百川'],
  },
  {
    norm: 'zero_one_ai',
    display: '01.AI (零一万物)',
    aliases: ['01ai', '01 ai', '零一万物'],
  },
  {
    norm: 'deepseek',
    display: 'DeepSeek (深度求索)',
    aliases: ['deepseek', '深度求索', '杭州深度求索'],
  },
  {
    norm: 'spirit_ai',
    display: 'Spirit AI (千寻智能)',
    aliases: ['spirit ai', 'spiritai', '千寻智能', '千寻'],
  },
  {
    norm: 'galaxea',
    display: 'Galaxea (星海图)',
    aliases: ['galaxea', 'galaxea ai', '星海图'],
  },
  {
    norm: 'xingdong_era',
    display: 'Robot Era (星动纪元)',
    aliases: ['robot era', 'robotera', '星动纪元'],
  },
  {
    norm: 'fourier_intelligence',
    display: 'Fourier (傅利叶智能)',
    aliases: ['fourier', 'fourier intelligence', '傅利叶智能', '傅利叶'],
  },
  {
    norm: 'limx_dynamics',
    display: 'LimX Dynamics (逐际动力)',
    aliases: ['limx', 'limx dynamics', '逐际动力'],
  },
  {
    norm: 'noetix',
    display: 'Noetix Robotics (松延动力)',
    aliases: ['noetix', 'noetix robotics', '松延动力'],
  },
  {
    norm: 'engineai',
    display: 'EngineAI (众擎机器人)',
    aliases: ['engineai', '众擎机器人', '众擎'],
  },
  {
    norm: 'tars_robotics',
    display: '它石智航',
    aliases: ['它石智航'],
  },
  {
    norm: 'moore_threads',
    display: 'Moore Threads (摩尔线程)',
    aliases: ['moore threads', '摩尔线程'],
  },
  {
    norm: 'biren_tech',
    display: 'Biren Tech (壁仞科技)',
    aliases: ['biren', 'biren tech', '壁仞科技'],
  },
  {
    norm: 'enflame',
    display: 'Enflame (燧原科技)',
    aliases: ['enflame', '燧原科技', '燧原'],
  },
  {
    norm: 'metax',
    display: 'MetaX (沐曦)',
    aliases: ['metax', '沐曦', '沐曦集成电路'],
  },
] as const

const ALIAS_LOOKUP = new Map<string, { norm: string; display: string }>()

function compactLookupKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\u2018\u2019'"`.,;:!?()[\]{}<>《》「」『』【】（）\-_/\\&+·•]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function compactNoSpaceKey(raw: string): string {
  return compactLookupKey(raw).replace(/\s+/g, '')
}

for (const entry of CANONICAL_COMPANY_ALIASES) {
  const target = { norm: entry.norm, display: entry.display }
  ALIAS_LOOKUP.set(compactLookupKey(entry.norm), target)
  ALIAS_LOOKUP.set(compactNoSpaceKey(entry.norm), target)
  ALIAS_LOOKUP.set(compactLookupKey(entry.display), target)
  ALIAS_LOOKUP.set(compactNoSpaceKey(entry.display), target)
  for (const alias of entry.aliases) {
    ALIAS_LOOKUP.set(compactLookupKey(alias), target)
    ALIAS_LOOKUP.set(compactNoSpaceKey(alias), target)
  }
}

const LEGAL_SUFFIX_RE =
  /(?:,?\s+|\s+)(?:inc\.?|incorporated|corp\.?|corporation|llc|l\.l\.c\.?|ltd\.?|limited|pbc|public benefit corporation|co\.?|company|holdings?|group|lp|l\.p\.?|llp|plc|gmbh|s\.a\.?|sas|bv|nv|pte\.?\s*ltd\.?|ag)\s*$/gi

const CN_LEGAL_SUFFIX_RE =
  /(?:股份有限公司|有限责任公司|科技有限公司|智能科技有限公司|信息科技有限公司|网络科技有限公司|技术有限公司|有限公司)\s*$/g

const CN_CITY_PREFIX_RE = /^(?:北京|上海|杭州|深圳|广州|苏州|南京|成都|合肥|武汉|西安|天津|重庆)/

function stripCompanyDecorations(raw: string): { primary: string; alternates: string[] } {
  const trimmed = (raw || '').trim()
  if (!trimmed) return { primary: '', alternates: [] }

  const alternates: string[] = []
  // Capture parenthetical content as potential alias before stripping (e.g. "Robbyant (灵波科技)", "Cursor (Anysphere)")
  const parenRe = /[(（]([^()（）]{1,80})[)）]/g
  let m: RegExpExecArray | null
  while ((m = parenRe.exec(trimmed)) !== null) {
    const inner = m[1]!.trim()
    if (inner) alternates.push(inner)
  }

  let primary = trimmed.replace(/[(（][^()（）]*[)）]/g, ' ').trim()
  // Handle slash-separated bilingual names like "Robbyant / 灵波科技"
  if (primary.includes('/')) {
    const parts = primary.split('/').map((p) => p.trim()).filter(Boolean)
    if (parts.length > 1) {
      primary = parts[0]!
      alternates.push(...parts.slice(1))
    }
  }

  // Iteratively strip trailing legal suffixes (e.g. "Holdings, Inc.")
  for (let i = 0; i < 3; i += 1) {
    const next = primary
      .replace(LEGAL_SUFFIX_RE, '')
      .replace(CN_LEGAL_SUFFIX_RE, '')
      .replace(/[,\s.*]+$/, '')
      .trim()
    if (next === primary || !next) break
    primary = next
  }

  return { primary, alternates }
}

/**
 * Deterministic, cross-lingual company name normalizer.
 *
 * Strips legal suffixes (`Inc.`, `Corp.`, `LLC`, `Ltd.`, `PBC`, `Co.`, Chinese `科技有限公司`, etc.),
 * handles parenthetical/slash bilingual forms, and resolves canonical aliases across overseas and China entities.
 * Always returns a lowercase ASCII/CJK slug safe for `recordKey` usage.
 */
export function normalizeCompanyName(raw: string): string {
  const trimmed = (raw || '').trim()
  if (!trimmed) return ''

  // Direct alias hit before stripping (handles exact symbols like "π" or "01.AI")
  const directHit =
    ALIAS_LOOKUP.get(compactLookupKey(trimmed)) ?? ALIAS_LOOKUP.get(compactNoSpaceKey(trimmed))
  if (directHit) return directHit.norm

  const { primary, alternates } = stripCompanyDecorations(trimmed)
  const candidates = [primary, ...alternates]
  if (primary && CN_CITY_PREFIX_RE.test(primary)) {
    candidates.push(primary.replace(CN_CITY_PREFIX_RE, '').trim())
  }
  for (const candidate of candidates) {
    if (!candidate) continue
    const hit =
      ALIAS_LOOKUP.get(compactLookupKey(candidate)) ??
      ALIAS_LOOKUP.get(compactNoSpaceKey(candidate))
    if (hit) return hit.norm
  }

  const base = primary || trimmed
  // Keep ASCII alphanumerics + CJK Unified Ideographs, joining tokens with single underscore
  const slug = base
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '_')
    .replace(/^_+|_+$/g, '')

  if (!slug) return ''
  const slugHit = ALIAS_LOOKUP.get(slug.replace(/_/g, ' ')) ?? ALIAS_LOOKUP.get(slug.replace(/_/g, ''))
  if (slugHit) return slugHit.norm
  return slug
}

/**
 * Return the preferred human-readable display name for a company, using canonical bilingual
 * display names for known high-profile entities and cleaned base names otherwise.
 */
export function canonicalCompanyDisplay(raw: string): string {
  const trimmed = (raw || '').trim()
  if (!trimmed) return ''
  const directHit =
    ALIAS_LOOKUP.get(compactLookupKey(trimmed)) ?? ALIAS_LOOKUP.get(compactNoSpaceKey(trimmed))
  if (directHit) return directHit.display

  const { primary, alternates } = stripCompanyDecorations(trimmed)
  const candidates = [primary, ...alternates]
  if (primary && CN_CITY_PREFIX_RE.test(primary)) {
    candidates.push(primary.replace(CN_CITY_PREFIX_RE, '').trim())
  }
  for (const candidate of candidates) {
    if (!candidate) continue
    const hit =
      ALIAS_LOOKUP.get(compactLookupKey(candidate)) ??
      ALIAS_LOOKUP.get(compactNoSpaceKey(candidate))
    if (hit) return hit.display
  }

  return primary || trimmed
}

/**
 * Match all tracked investors mentioned in a piece of text (Chinese or English).
 * Uses word-boundary checks for short ASCII aliases (e.g. `gv`, `meta`, `aws`) to avoid false positives.
 */
export function matchTrackedInvestorsInText(
  text: string,
  regionFilter?: InvestorRegion,
): InvestorSpec[] {
  if (!text || !text.trim()) return []
  const lower = text.toLowerCase()
  const matched: InvestorSpec[] = []
  const seen = new Set<string>()

  for (const inv of PRIMARY_MARKET_INVESTORS) {
    if (regionFilter && inv.region !== regionFilter) continue
    for (const alias of inv.aliases) {
      const a = alias.toLowerCase()
      const isAscii = /^[a-z0-9_\s.&-]+$/.test(a)
      let hit = false
      if (isAscii) {
        const escaped = a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i')
        hit = re.test(lower)
      } else {
        hit = text.includes(alias)
      }
      if (hit && !seen.has(inv.slug)) {
        seen.add(inv.slug)
        matched.push(inv)
        break
      }
    }
  }
  return matched
}

/**
 * Resolve an investor slug or alias string to its canonical `InvestorSpec`, if known.
 */
export function resolveInvestorSpec(slugOrAlias: string): InvestorSpec | undefined {
  const key = (slugOrAlias || '').trim().toLowerCase()
  if (!key) return undefined
  const direct = INVESTOR_BY_SLUG.get(key)
  if (direct) return direct
  for (const inv of PRIMARY_MARKET_INVESTORS) {
    if (inv.aliases.some((a) => a.toLowerCase() === key)) return inv
  }
  return undefined
}
