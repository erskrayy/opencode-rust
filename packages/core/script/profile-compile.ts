import { compileProfile, validateProfile } from "../src/config/profiles"

try {
  const input: unknown = JSON.parse(await Bun.stdin.text())
  console.log(JSON.stringify(compileProfile(validateProfile(input))))
} catch {
  // Never echo user input, JSON parser excerpts, headers or secret references.
  console.error("Invalid API profile. Check the URL, protocol, models and secret references.")
  process.exitCode = 1
}
