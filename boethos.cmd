@echo off
rem boethos entry: boethos.cmd "<goal>" [--dry-run^|--allow-act^|--json^|--fixture ...]
node "%~dp0boethos.mjs" --goal %*
