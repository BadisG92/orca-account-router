# orca-account-router: acr CLI (src/) + thin Orca plugin (plugin/)
default:
    @just --list

# Install dev tooling (typescript, node types) and link acr into ~/.local/bin
setup:
    pnpm install
    ln -sf "{{justfile_directory()}}/bin/acr" ~/.local/bin/acr
    orca plugin types plugin --json >/dev/null

test:
    node --test test/

lint:
    biome check src test plugin/worker.ts

fmt:
    biome format --write src test plugin/worker.ts

typecheck:
    pnpm exec tsc -p .
    pnpm exec tsc -p plugin

# Everything CI-like: lint, types, tests, plugin validation
check: lint typecheck test
    orca plugin validate plugin --json >/dev/null && echo "plugin valid"

# Reinstall the Orca plugin after editing plugin/ (prints the approval command to re-run)
plugin-install:
    orca plugin install ./plugin --json
