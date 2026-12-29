// The core sets the theme of the window (APP-5). The components need it as a class.
const dark = window.matchMedia('(prefers-color-scheme: dark)')
const apply = (): void => void document.documentElement.classList.toggle('dark', dark.matches)

export function followTheme(): void {
  apply()
  dark.addEventListener('change', apply)
}
