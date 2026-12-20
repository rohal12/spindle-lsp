import { VERSION } from './version.js';

const args = process.argv.slice(2);
const terminator = args.indexOf('--');
const optionArgs = terminator === -1 ? args : args.slice(0, terminator);

const HELP = `\
spindle-lsp v${VERSION}
Language Server Protocol server for Spindle story format

Usage:
  spindle-lsp                Start the LSP server (stdio)
  spindle-lsp check <files>  Lint .twee/.tw files
  spindle-lsp format <files> Format .twee/.tw files in place
  spindle-lsp mcp            Start the MCP server

File selection:
  Check and format default to the project's Twee sources.
  Directory and glob scans skip hidden entries, node_modules, dist and build.
  Pass an existing file path to select an excluded file explicitly.

Options:
  --help, -h                 Show this help message
  --version, -v              Show version number

Host trust environment:
  SPINDLE_LSP_TRUSTED_FORMAT=1 Allow executable Prettier configs and plugins (CLI, LSP and MCP)
  SPINDLE_LSP_TRUSTED_PLAY=1   Allow trusted stories to access host files, environment and commands

Check options:
  --format <pretty|json|sarif>   Output format (default: pretty)
  --severity <level>             Minimum severity: error, warning, info, hint
  --config <path>                Path to config file
  --max-line-length <n>          Warn on lines exceeding n characters`;

if (optionArgs.includes('--help') || optionArgs.includes('-h')) {
  console.log(HELP);
  process.exitCode = 0;
} else if (optionArgs.includes('--version') || optionArgs.includes('-v')) {
  console.log(VERSION);
  process.exitCode = 0;
} else if (args[0] === 'check') {
  const { runCheck } = await import('./cli/check.js');
  // Let pending stdout/stderr writes drain before Node exits.
  process.exitCode = await runCheck(args.slice(1));
} else if (args[0] === 'format') {
  const { runFormat } = await import('./cli/format.js');
  process.exitCode = await runFormat(args.slice(1));
} else if (args[0] === 'mcp') {
  const { startMcpServer } = await import('./mcp/server.js');
  await startMcpServer(VERSION);
} else {
  // Default: start LSP server
  const { startServer } = await import('./server/server.js');
  startServer(args);
}
