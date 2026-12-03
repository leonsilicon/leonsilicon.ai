import assert from "node:assert/strict";
import test from "node:test";
import { safeFilename, uploadRefusal } from "#media";

// TestRefusedUploadReasons and TestSafeFilenames in beeperd/internal/format/format_test.go.
test("local media names and upload guards match the Go cases", () => {
  const state = "/opt/data/beeper-inbox/state";
  const hidden = "hidden files and folders (such as .env or .ssh) can't be sent";
  const credential = "the filename looks like a credential or configuration file";
  const privateState = "it is inside beeper-inbox's private state";
  const blocked: Record<string, string> = {
    "/opt/data/.env": hidden,
    "/opt/data/.ssh/id_ed25519": hidden,
    "/opt/data/beeper-inbox/state/pickle.db": privateState,
    [state]: privateState,
    "/opt/data/google_token.json": credential,
    "/opt/data/config.yaml": credential,
    "/opt/data/config.yml": credential,
    "/opt/data/auth.json": credential,
    "/opt/data/My-Private_Key.txt": credential,
    "/opt/data/privatekey": credential,
    "/opt/data/server.PEM": credential,
    "/opt/data/a.key": credential,
    "/opt/data/cert.p12": credential,
    "/opt/data/mcp-tokens/a.txt": "it is inside Hermes's MCP token store",
    "/opt/data/PASSWORDS.txt": credential,
    "/opt/data/id_rsa.pub": credential,
    "/opt/data/x.env.txt": credential,
  };
  for (const [input, expected] of Object.entries(blocked)) {
    assert.equal(uploadRefusal(input, state), expected, input);
  }
  for (const input of [
    "/opt/data/beeper-inbox/state2/x.txt",
    "/opt/data/artifacts/report.pdf",
    "/tmp/photo.jpg",
    "/opt/data/pem.txt",
    "/opt/data/keys.txt",
    "/opt/data/secretary/notes.txt",
    "/",
    "",
  ])
    assert.equal(uploadRefusal(input, state), "", input);
  for (const [input, expected] of [
    ["a\\b\\c.txt", "c.txt"],
    ['re<po>rt: "final"|?*.pdf', "re_po_rt_ _final_.pdf"],
    ["tab\there" + String.fromCodePoint(1) + ".txt", "tab_here_.txt"],
    ["  spaced.txt  ", "spaced.txt"],
    ["...", "x"],
    ["dir/", "x"],
    ["a__b___c", "a_b_c"],
    ["a<>b", "a_b"],
    [".\u00A0x ", "x"],
    ["x".repeat(130) + ".pdf", "x".repeat(116) + ".pdf"],
    ["👍".repeat(61) + ".png", "👍".repeat(58) + ".png"],
    ["👍".repeat(61) + "x.png", "👍".repeat(57) + "x.png"],
    ["_", "_"],
    [" . ", "."],
  ] as const)
    assert.equal(safeFilename(input, "x"), expected, input);
});
