import { logger } from "@ha/logger"
import { appendFileSync } from "node:fs"

/**
 * Logs `text`, and for a job on the reviewed list adds it to the job's receipt, which is all a job
 * that changes something returns. The launcher takes no dot and no colon into a receipt, so that no
 * address gets there: a line with one is left out.
 */
const note = (text: string): void => {
  logger.info(text)
  const file = process.env.HOME_OPS_NOTES
  if (file)
    appendFileSync(file, `${text.replace(/: /g, " - ").replace(/\.$/, "")}\n`)
}

export { note }
