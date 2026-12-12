#!/usr/bin/env node
/**
 * ProctiraERP Plugin CLI
 *
 * Command-line interface for plugin development:
 * - proctira-plugin validate   Validate the plugin manifest
 *
 * PRC-M605 (topic 15, owner-approved 2026-10-27): the init/dev/test/build
 * commands only printed text and the dev server never loaded a plugin, so that
 * dev tooling is retired. Use `createTestHarness` from
 * `@proctira/plugin-sdk/testing` with your own test runner instead.
 */

const COMMANDS = {
  validate: 'Validate the plugin manifest and configuration',
  help: 'Show this help message',
} as const;

/** Commands removed under PRC-M605; they fail instead of printing fake progress. */
const RETIRED_COMMANDS: ReadonlySet<string> = new Set(['init', 'dev', 'test', 'build']);

function printHelp(): void {
  console.log('ProctiraERP Plugin CLI\n');
  console.log('Usage: proctira-plugin <command>\n');
  console.log('Commands:');
  for (const [cmd, desc] of Object.entries(COMMANDS)) {
    console.log(`  ${cmd.padEnd(12)} ${desc}`);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === 'help' || command === '--help') {
    printHelp();
    return;
  }

  if (RETIRED_COMMANDS.has(command)) {
    console.error(
      `The '${command}' command was retired (PRC-M605). Use 'validate', and run ` +
        'createTestHarness from @proctira/plugin-sdk/testing in your own test runner.',
    );
    process.exit(1);
    return;
  }

  switch (command) {
    case 'validate':
      console.log('[validate] Validating plugin manifest...');
      await runValidation();
      break;

    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
}

async function runValidation(): Promise<void> {
  try {
    const fs = await import('fs');
    const path = await import('path');

    // Try to find manifest in common locations
    const manifestPaths = [
      path.resolve(process.cwd(), 'manifest.json'),
      path.resolve(process.cwd(), 'src', 'manifest.json'),
    ];

    let manifestPath: string | null = null;
    for (const p of manifestPaths) {
      if (fs.existsSync(p)) {
        manifestPath = p;
        break;
      }
    }

    if (!manifestPath) {
      // PRC-L482: fail closed. A validate command that finds no manifest must
      // NOT exit 0 — a CI gate relying on it would otherwise pass invalid or
      // misplaced manifests through to registration.
      console.error('  ✗ No manifest.json found in ./ or ./src.');
      console.error('  Export your manifest to manifest.json or pass a built entry file.');
      process.exit(1);
    }

    const content = fs.readFileSync(manifestPath, 'utf-8');
    const manifest: unknown = JSON.parse(content);

    const { validateManifest } = await import('../manifest/index.js');
    const result = validateManifest(manifest);

    if (result.valid) {
      console.log('  ✓ Manifest is valid');
    } else {
      console.error('  ✗ Manifest validation failed:');
      for (const err of result.errors) {
        console.error(`    [${err.path}] ${err.message}`);
      }
      process.exit(1);
    }

    if (result.warnings.length > 0) {
      console.log('  Warnings:');
      for (const warn of result.warnings) {
        console.log(`    ⚠ [${warn.path}] ${warn.message}`);
      }
    }
  } catch (error) {
    console.error('  Failed to validate:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
