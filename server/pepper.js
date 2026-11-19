// npm run pepper: print a new random pepper, e.g. to add as JOB_TRACKER_PEPPER in Vercel.
import { newPepper } from './config.js'

console.log(newPepper())
