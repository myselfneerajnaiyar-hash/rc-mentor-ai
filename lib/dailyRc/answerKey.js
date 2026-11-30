export function normalizeDailyRcCorrectAnswer(value, optionCount = 4) {
  let index = null
  if (typeof value === "number" && Number.isInteger(value)) {
    index = value - 1
  } else if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    index = Number(value) - 1
  } else if (typeof value === "string" && /^[A-D]$/i.test(value)) {
    index = value.toUpperCase().charCodeAt(0) - 65
  }

  if (!Number.isInteger(index) || index < 0 || index >= optionCount) return null
  return index
}

export function dailyRcOptionLetter(index) {
  if (index == null) return null
  if (!Number.isInteger(index) || index < 0 || index > 25) throw new Error("Invalid option index")
  return String.fromCharCode(65 + index)
}
