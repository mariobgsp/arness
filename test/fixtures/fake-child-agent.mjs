#!/usr/bin/env node
/**
 * fake-child-agent — stdio fixture for the arness agent delegation tests.
 *
 * Reads one JSON object from stdin ({prompt, role, ...}), writes one capped
 * JSON object ({summary, findings, files, followUps}) to stdout. No network.
 *
 * Modes (argv):
 *   --hang        read stdin, then never reply (timeout path)
 *   --big-output  emit a summary far past the 8k output cap (truncate path)
 */
import { argv, stdin, stdout } from "node:process";

const flags = new Set(argv.slice(2));
let buf = "";
stdin.setEncoding("utf8");
stdin.on("data", (chunk) => {
 buf += chunk;
});
stdin.on("end", () => {
 if (flags.has("--hang")) {
  setInterval(() => {}, 60_000); // never reply, never exit (timeout path)
  return;
 }
 let input = {};
 try {
  input = buf.trim() === "" ? {} : JSON.parse(buf);
 } catch {
  input = {};
 }
 const prompt = typeof input.prompt === "string" ? input.prompt : "";
 const role = typeof input.role === "string" ? input.role : "explore";
 const summary = flags.has("--big-output")
  ? `big:${"x".repeat(20_000)}`
  : `child summary for role=${role} prompt=${prompt.slice(0, 120)}`;
 stdout.write(
  `${JSON.stringify({ summary, findings: ["f1"], files: ["a.ts"], followUps: ["u1"] })}\n`,
 );
});
