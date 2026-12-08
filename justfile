# Standard entry points. Phase 1 (research): no code yet.
default:
    @just --list

# Validate docs only for now; plugin checks arrive in phase 2
check:
    @test -f AGENTS.md && echo "phase 1: docs only"
