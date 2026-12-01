# Homebrew cask for Arbor. Install with:
#   brew tap adityaaravind/arbor https://github.com/adityaaravind/arbor
#   brew install --cask arbor
# Updated for each release by scripts/update-manifests.mjs.
cask "arbor" do
  arch arm: "arm64", intel: "x64"

  version "0.7.0-beta"
  sha256 arm:   "d9e0d250e72f6c9ee16156a6369a00d956baa6428559038e2318459bb9a051ef",
         intel: "ec25074b042967c7bead0c1be69c0c4e3ec005504e37ce40f3ed10e2a89423f4"

  url "https://github.com/adityaaravind/arbor/releases/download/v#{version}/Arbor-#{version}-#{arch}.dmg"
  name "Arbor"
  desc "Browser with a live trail graph and a built-in security center"
  homepage "https://github.com/adityaaravind/arbor"

  depends_on macos: ">= :monterey"

  app "Arbor.app"

  # Arbor is free and open source and is ad-hoc signed, not notarized (that needs a paid Apple
  # Developer account). Clearing the quarantine flag on install spares users the
  # "unidentified developer" prompt. Remove this block if Arbor is ever notarized.
  postflight do
    system_command "/usr/bin/xattr", args: ["-dr", "com.apple.quarantine", "#{appdir}/Arbor.app"]
  end

  zap trash: [
    "~/Library/Application Support/Arbor",
    "~/Library/Caches/Arbor",
    "~/Library/Preferences/dev.arbor.browser.plist",
    "~/Library/Saved Application State/dev.arbor.browser.savedState",
  ]
end
