# Add the full MeetMind source to this repository

The GitHub repository is https://github.com/ashishjha-ai/MeetMind. The README, ignore rules, and documentation have been added. To add the complete source tree from the prepared ZIP:

1. Download and extract the **MeetMind 0.4.0 source ZIP** provided in this chat.
2. Clone the repository:

   ```powershell
   git clone https://github.com/ashishjha-ai/MeetMind.git
   ```

3. Copy the extracted `MeetMind` folder contents into the cloned `MeetMind` folder, replacing the README if prompted. Keep `.gitignore` and do not copy `node_modules`, `.venv`, `dist`, `server/.env`, cache files, or API keys.
4. From the cloned repository folder, run:

   ```powershell
   git add .
   git commit -m "feat: add MeetMind source, tests, and documentation"
   git push origin main
   ```

Authenticate with GitHub when Git prompts you. Never place a personal access token in a source file.
