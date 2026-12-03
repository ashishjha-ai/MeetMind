# Push the full MeetMind source to GitHub

The repository already contains the project overview and setup documentation:

https://github.com/ashishjha-ai/MeetMind

To upload the complete application source, tests, website, and assets from Windows:

1. Download and extract `MeetMind-0.4.0-source.zip`.
2. Make sure [Git for Windows](https://git-scm.com/download/win) is installed.
3. Open PowerShell in the extracted `MeetMind` folder.
4. Run:

   ```powershell
   Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
   .\PUSH_TO_GITHUB.ps1
   ```

5. Press Enter to accept the default local clone folder, or enter a different folder. Authenticate with GitHub when Git asks.

The script clones or updates `ashishjha-ai/MeetMind`, copies the project source, stages the changes, commits them, and pushes to `main`. It excludes `node_modules`, `dist`, Python environments/caches, and `.env` files.

Never add an API key, password, meeting recording, private transcript, or local `server/.env` file to a public repository.
