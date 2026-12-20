# Snake World: Authoritative Arena WebSocket Server

## Deploy on Render (Free Web Service)
1. Upload `index.js`, `package.json`, and `README.md` to a new public GitHub repository (for example, `snake-world-server`).
2. In Render, click **New -> Web Service**, paste your GitHub repository URL, and configure:
   - **Runtime**: Node
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance Type**: Free
3. Under **Environment Variables**, add:
   - `SUPABASE_JWT_SECRET` = Your Supabase JWT Secret (from Supabase -> Project Settings -> API -> JWT Settings).
4. Click **Deploy Web Service**. Once live, copy the `https://...onrender.com` URL and replace `https://` with `wss://` to connect the Snake World client.
