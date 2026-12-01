import { createContext } from 'react'
import { FACILITIES } from './facilities'

// Which Google connections are live and the real property list
// (Marketing.jsx), for the controls every tab carries. Nothing live by default: the sample pages.
export const MarketingLive = createContext({ gbp: false, properties: FACILITIES })
