// The licences of the app and of the installed builds (APP-36).

/** A library that is a part of the app. */
export interface Library {
  name: string
  version: string
  /** SPDX expression. */
  licence: string | null
  text: string | null
  /** The page of the library, for one without a text. */
  url: string | null
}

export interface BuildLicences {
  package: string
  name: string
  version: string
  revision: number
  /** SPDX ids of all parts. Empty: the app does not know them. */
  licences: string[]
  /** The app can show the licence texts. */
  notices: boolean
}

export interface LicencesView {
  libraries: Library[]
  builds: BuildLicences[]
}
