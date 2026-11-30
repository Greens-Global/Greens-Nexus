import { createContext } from 'react'

// Which Google connections are live (Marketing.jsx), for the controls every
// tab's bar carries. Nothing live by default: the sample pages.
export const MarketingLive = createContext({ gbp: false })
