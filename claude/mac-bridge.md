<!-- mac-bridge:start (managed by dotfiles install.sh) -->
## Testing the mobile app on Sergi's Mac (mac-bridge MCP)

The `mac-bridge` MCP tools drive the iOS simulator and Android emulator on Sergi's Mac. The Mac only runs the device commands; you do the analysis. Screenshots come back as images, and the app's JS console streams into your own Metro log.

- **Wiring:** a watcher on the Mac opens a tunnel to every running Roverspace within about 60s (`localhost:8765` here goes to the Mac). If `mac-bridge` is missing or failed, the Mac is asleep or offline, or the tunnel is still opening. Wait a minute, then ask the user to run `/mcp` to reconnect. Do not try to start anything on the Mac yourself.
- **Metro here:** run `pnpm start` in `src/frontend/reactNativeApp`, in the background, logging to `/tmp/mac-bridge/metro.log`. Ready when `curl -s localhost:8081/status` prints `packager-status:running`.
- **Point the app at it:** call `set_metro` with host `http://dev.$CODER_WORKSPACE_NAME.$CODER_WORKSPACE_OWNER_NAME.coder:8081`, then `relaunch`. `relaunch` waits for the first drawn screen and returns a screenshot.
- **Proof the app loaded your bundle:** `Running "reactNativeApp"` appears in your Metro log after the relaunch. `Android Bundled ... (1 module)` alone is a cache hit and proves little.
- **Native build:** keep the installed build. Call `fetch` only when a red box or log shows a native mismatch, such as `Verify that a module by this name is registered in the native binary`, `React Native version mismatch` or `ViewManagerResolver returned null`. If `fetch` returns `needs_auth`, ask the user to run `aws sso login --profile dev` on the Mac.
- **Limits:** iOS supports screenshots, deeplinks and relaunch only. Tap and type work on Android only. The Mac has one emulator and one simulator shared by all Roverspaces, so call `status` first and do not fight another session over the device.
<!-- mac-bridge:end -->
