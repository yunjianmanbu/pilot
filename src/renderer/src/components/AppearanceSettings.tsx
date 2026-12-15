import type {
  FontSizePreference,
  SettingsView,
  ThemeMode,
  UiMode,
} from '../../../shared/types'
import type { LocaleSetting } from '../../../shared/i18n'
import { t } from '../i18n'
import { startThemeReveal } from '../theme-reveal'
import { Field } from './form-fields'
import { SelectMenu } from './SelectMenu'

const FONT_SIZE_OPTIONS: Array<{ value: FontSizePreference; label: string }> = [
  { value: 'standard', label: t("标准") },
  { value: 'large', label: t("大") },
  { value: 'xlarge', label: t("特大") },
]

/**
 * 界面模式两项。名字只写两个词，不写「简单 / 开发者」：前者听着像在说用户不懂，
 * 后者把不写代码但跑自动化的人排除在外。
 */
const UI_MODE_OPTIONS: Array<{ value: UiMode; label: string; hint: string }> = [
  { value: 'daily', label: t('日常'), hint: t('只显示常用设置，其余收起来。') },
  { value: 'pro', label: t('专业'), hint: t('显示全部设置与运行细节。') },
]

/**
 * 「外观与语言」的字段组：主题、字号、界面语言。
 *
 * 只做受控渲染，不自己保存——这些值现在归设置弹窗的整表保存，
 * 弹窗负责预览（选中立刻改 `data-theme`）、提交与关闭时回滚，
 * 否则弹窗底部一个「保存设置」、这一块又一个「保存」，同一张表会有两个真相。
 *
 * 唯一自己动手的地方是主题那一组按钮：圆形展开要在点击瞬间同步改掉
 * `data-theme`（弹窗的 effect 要等下一次渲染），所以这里先写 DOM 再通知
 * 上层；弹窗随后写同一个值，不冲突。
 */
export function AppearanceSettings({
  theme,
  fontSize,
  locale,
  systemLocale,
  uiMode,
  onThemeChange,
  onFontSizeChange,
  onLocaleChange,
  onUiModeChange,
}: {
  theme: ThemeMode
  fontSize: FontSizePreference
  locale: LocaleSetting
  /** 当前系统语言，用于「跟随系统」那一项的说明。 */
  systemLocale: SettingsView['systemLocale']
  uiMode: UiMode
  onThemeChange: (value: ThemeMode) => void
  onFontSizeChange: (value: FontSizePreference) => void
  onLocaleChange: (value: LocaleSetting) => void
  onUiModeChange: (value: UiMode) => void
}) {
  /**
   * 点「深色 / 浅色」：与标题栏那颗切换图标同一个圆心，主题从图标处铺开——
   * 起点固定在用户认得的那个按钮上，不跟着设置弹窗在窗口里的位置跑。已经
   * 选中同一档时不重放动画——同一个主题再展开一次，看起来像是没响应。
   */
  const pickTheme = (value: ThemeMode): void => {
    if (value === theme) return
    startThemeReveal(null, () => {
      document.documentElement.dataset['theme'] = value
      onThemeChange(value)
    })
  }
  return (
    <>
      <div className="appearance-block">
        <span className="field-label">{t("界面模式")}</span>
        <div className="appearance-modes" role="group" aria-label={t("界面模式")}>
          {UI_MODE_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className={`appearance-mode${uiMode === option.value ? ' is-on' : ''}`}
              onClick={() => onUiModeChange(option.value)}
              aria-pressed={uiMode === option.value}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p className="settings-hint">
          {UI_MODE_OPTIONS.find((option) => option.value === uiMode)?.hint}
          {t("切到「专业」随时找回，能力一项没少。")}
        </p>
      </div>

      <div className="appearance-block">
        <span className="field-label">{t("主题模式")}</span>
        <div className="appearance-modes" role="group" aria-label={t("主题模式")}>
          <button
            type="button"
            className={`appearance-mode${theme === 'dark' ? ' is-on' : ''}`}
            onClick={() => pickTheme('dark')}
            aria-pressed={theme === 'dark'}
          >
            {t("深色")}
          </button>
          <button
            type="button"
            className={`appearance-mode${theme === 'light' ? ' is-on' : ''}`}
            onClick={() => pickTheme('light')}
            aria-pressed={theme === 'light'}
          >
            {t("浅色")}
          </button>
        </div>
      </div>

      <div className="appearance-block">
        <span className="field-label">{t("字号")}</span>
        <div className="appearance-modes" role="group" aria-label={t("字号")}>
          {FONT_SIZE_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className={`appearance-mode${fontSize === option.value ? ' is-on' : ''}`}
              onClick={() => onFontSizeChange(option.value)}
              aria-pressed={fontSize === option.value}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p className="settings-hint">
          {t("只放大文字，按钮和间距保持不变；标准就是原来的字号。")}
        </p>
      </div>

      <div className="field-grid">
        <Field
          label={t("界面语言")}
          hint={t("系统语言：{locale}", { locale: systemLocale || '—' })}
        >
          <SelectMenu
            value={locale}
            options={[
              {
                value: 'auto',
                label: `${t("跟随系统")} · ${systemLocale || 'Auto'}`,
              },
              { value: 'zh-CN', label: t("简体中文") },
              { value: 'en', label: 'English' },
            ]}
            onChange={(value) => onLocaleChange(value as LocaleSetting)}
            ariaLabel={t("界面语言")}
          />
        </Field>
      </div>
    </>
  )
}
