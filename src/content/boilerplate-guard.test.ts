import { describe, expect, it } from 'vitest'
import { guardArticleText, stripBoilerplateLines } from './boilerplate-guard.ts'

// 真实活体上抓到的两种误报形状：Hearst 系的广告拦截错误桩（ctpost.com），以及
// 空壳导航/页脚页（sputniknews.com）。两者都超过 MIN_ARTICLE_CHARS=200，靠字数拦不住。
const CTPOST_ADBLOCK_STUB =
  "A required part of this site couldn't load. This may be because of a slow internet connection, a browser extension, or an ad blocker. Try disabling your ad blocker and refreshing the page. If that doesn't work, please visit our help page or contact customer support."

const SPUTNIK_NAV_SHELL = [
  'News', 'World', 'Politics', 'Business', 'Tech', 'Sports', 'Opinion', 'Columns',
  'Radio', 'Photo', 'Video', 'Log in or register', 'Search', 'Trending',
  'Vladimir Putin', 'Russia', 'US', 'NATO', 'Syria', 'Ukraine',
  'Terms of Use', 'Cookie Policy', 'Privacy Policy', 'Contact Us', 'About Us', 'Feedback',
  '© 2019 Sputnik. All rights reserved',
  'loader.svg',
].join('\n')

const EN_ARTICLE = [
  'The city council voted on Tuesday to approve a new transit plan that would add three bus lines and extend service hours across the northern districts.',
  'Supporters said the proposal would make it easier for residents to reach hospitals and schools without owning a car, while critics questioned how the agency would pay for the additional drivers.',
  'The plan takes effect next spring and will be reviewed after its first year of operation.',
].join('\n')

const ZH_ARTICLE = [
  '国务院常务会议今天审议通过了关于进一步优化营商环境的若干措施，要求各地在年底前完成涉企收费清单的清理和公开工作。',
  '会议指出，要持续降低制度性交易成本，加强对中小微企业的融资支持，切实解决企业反映强烈的突出问题。',
  '有关部门负责人表示，下一步将加大监督检查力度，对违规收费行为依法依规严肃处理，确保各项政策落到实处。',
].join('\n')

const KO_ARTICLE = [
  '서울시는 내년부터 주요 지하철역에 인공지능 기반 승객 안내 시스템을 시범 운영한다고 밝혔다.',
  '시는 혼잡 시간대 승객 흐름을 실시간으로 분석해 출구와 환승 경로를 안내할 계획이다.',
  '시범 운영 결과를 바탕으로 대상 역을 단계적으로 확대할 예정이다.',
].join('\n')

const PT_ARTICLE = [
  'A prefeitura anunciou nesta segunda-feira um novo programa de incentivo à leitura nas escolas municipais, com a distribuição de livros e a criação de clubes de leitura.',
  'Segundo a secretaria de educação, a iniciativa deve atender mais de duzentos mil estudantes até o final do próximo ano letivo.',
  'Os professores receberão formação específica para acompanhar as atividades e avaliar o progresso dos alunos.',
].join('\n')

// 从 AEB 181 语料里摘的原文片段（韩 / 葡短稿 / 葡长稿 / 英长稿 / 英技术稿），确保守卫不误伤
// 真实多语种新闻正文。
const AEB_KOREAN = '엘제이의 리벤지인가, 류화영의 코스프레인가\n\n[엔터미디어=정덕현의 이슈공감] 엘제이의 리벤지인가, 류화영의 피해자 코스프레인가. 시작은 엘제이의 일방적인 사진 공개로부터 비롯됐다. 그건 이 사안을 두고 벌어진 엘제이와 류화영의 진실공방이 어떤 결론을 내더라도 잘못된 일이다. 타인의 동의를 구하지 않고 일방적으로 두 사람의 관계를 담은 사진을 SNS에 공개한다는 건 분명한 사생활 침해이고, 나아가 ‘리벤지’의 성격을 가진 SNS 폭로로 여겨지기 때문이다.'
const AEB_PT_SHORT = 'A equipe do Serviço de Atendimento Domiciliar (SAD), do bairro Amizade, registrou nesta manhã o arrombamento de dois dos cinco automóveis da unidade. Os veículos estavam sem as respectivas baterias e com marcas de depredação. Foi feito boletim de ocorrência e a polícia foi até o local para verificar os danos nos veículos. Os pacientes agendados para o período da manhã desta sexta-feira estão sendo reagendados. A Secretaria de Saúde prevê que o atendimento estará normalizado a partir da tarde de hoje (5).'
const AEB_PT_LONG = 'O prof. Carlos Nadalim apresenta, neste vídeo, uma loja incrível nos EUA, repleta de materiais didáticos, livros e uma quantidade enorme de recursos educativos para crianças. Por que não temos uma assim no Brasil?\n\nAqui nos Estados Unidos você tem à disposição materiais voltados à aquisição da fluência em leitura. Há vários materiais, mas quero destacar um: um cronômetro para que pais e professores saibam quantas palavras seus filhos e alunos estão lendo por minuto.\n\nIsso é muito importante, porque a aquisição da fluência em leitura levará as crianças à compreensão de textos. É por isso que aqui você vai também encontrar materiais voltados à compreensão de leitura.'
const AEB_EN_LONG = '(CNN) President Donald Trump, according to the White House, made an unscheduled trip to Walter Reed hospital on Saturday for a "quick exam and labs" as the first stage of his annual physical.\n\nYou shouldn\'t just believe them.\n\nWhich is not to say that whatever happened on Saturday wasn\'t minor or maybe even routine. What it is to say is that this is a President and a White House who have set a standard of dishonesty and obfuscation -- up to and including the President\'s health -- that should force any rational person to question the explanation currently being offered by the White House.\n\nRemember what we already know about this President\'s health. Trump is 73 years old and is the oldest person ever to assume the presidency.'

describe('boilerplate guard', () => {
  it('rejects the real ctpost.com adblock error stub', () => {
    const got = guardArticleText(CTPOST_ADBLOCK_STUB)
    expect(got.ok).toBe(false)
    expect(got.reason).toMatch(/adblock|stub|anti-bot/i)
  })

  it('rejects the real sputniknews.com nav/footer/loader shell', () => {
    const got = guardArticleText(SPUTNIK_NAV_SHELL)
    expect(got.ok).toBe(false)
    expect(got.reason).toMatch(/nav|shell|boilerplate/i)
  })

  it.each([
    ['Cloudflare browser check', 'Checking your browser before accessing the site. This process is automatic. Your browser will redirect to your requested content shortly. Please allow up to 5 seconds...'],
    ['Cloudflare Just a moment', 'Just a moment... Enable JavaScript and cookies to continue'],
    ['JS required', 'Please enable JavaScript to view this page. You need to enable JavaScript and cookies in your browser settings.'],
    ['Access denied', 'Access Denied. You don\'t have permission to access this page on this server.'],
  ])('rejects %s stub', (_name, text) => {
    const got = guardArticleText(text)
    expect(got.ok).toBe(false)
  })

  it('strips standalone Advertisement and [relatedlinks] junk lines', () => {
    const raw = [
      '第一段正文，讲述一件完整的事情，足够长也足够像文章。',
      'Advertisement',
      '第二段正文，继续补充细节。',
      '[relatedlinks]',
      '第三段正文，收束全文。',
    ].join('\n')
    expect(stripBoilerplateLines(raw)).toBe([
      '第一段正文，讲述一件完整的事情，足够长也足够像文章。',
      '第二段正文，继续补充细节。',
      '第三段正文，收束全文。',
    ].join('\n'))
    const got = guardArticleText(raw)
    expect(got.ok).toBe(true)
    expect(got.text).not.toContain('Advertisement')
    expect(got.text).not.toContain('[relatedlinks]')
  })

  it('does not touch prose that merely mentions advertisements or related links', () => {
    const raw = 'The article explains how Advertisement networks track users and how [relatedlinks] metadata is used by publishers.'
    const got = guardArticleText(raw)
    expect(got.ok).toBe(true)
    expect(got.text).toBe(raw)
  })

  it.each([
    ['English short news', EN_ARTICLE],
    ['Chinese long article', ZH_ARTICLE],
    ['Korean article', KO_ARTICLE],
    ['Portuguese article', PT_ARTICLE],
    ['AEB Korean', AEB_KOREAN],
    ['AEB Portuguese short', AEB_PT_SHORT],
    ['AEB Portuguese long', AEB_PT_LONG],
    ['AEB English long', AEB_EN_LONG],
  ])('accepts real %s text (zero false positives)', (_name, text) => {
    const got = guardArticleText(text)
    expect(got.ok).toBe(true)
    expect(got.text).toBe(text)
  })

  it('accepts a long technical article that quotes anti-bot phrases (no false positive)', () => {
    const long = [
      ...Array.from({ length: 12 }, (_, i) =>
        `Paragraph ${i + 1} explains how a publisher diagnostic page can display the literal message "A required part of this site couldn't load" or "Please enable JavaScript" when an extension blocks a script.`),
    ].join('\n')
    const got = guardArticleText(long)
    expect(got.ok).toBe(true)
    expect(got.text.length).toBeGreaterThan(1200)
  })
})
