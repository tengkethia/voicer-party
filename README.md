# Voicer Party (with its own multiplayer server)

This folder is the whole game: the game page (`public/index.html`) and the small server
(`server.js`) that connects players in a room.

## Put it online (free, about 10 minutes)

1. **GitHub:** make a free account at github.com. Press **+** → **New repository**, name it
   `voicer-party`, choose **Public**, and create it.
2. On the new repository page, press **uploading an existing file**. Drag in **everything in this
   folder**: `server.js`, `package.json`, `package-lock.json`, `README.md` and the **public** folder.
   Press **Commit changes**. (Drag from a computer: phones can't upload folders.)
3. **Render:** go to render.com and sign up with your GitHub account.
4. Press **New** → **Web Service**, and pick your `voicer-party` repository.
5. Settings:
   - Language: **Node**
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: **Free**
6. Press **Create Web Service** (or **Deploy**). Wait until it says **Live**.
7. Your link is at the top, like `https://voicer-party.onrender.com`. Send that link to your friends.

## Good to know

- The free plan goes to sleep after 15 minutes with nobody playing. The first person to open the
  link after that waits about a minute while it wakes up.
- Clips are not stored on the server. The host's clips stay in the host's browser and are sent to
  the other players when a game starts.
- To update the game later: in your GitHub repository, open the `public` folder, press
  **Add file** → **Upload files**, upload the new `index.html`, and commit. Render updates by itself.

## Run it on your own computer (optional)

Install Node.js 18 or newer, then in this folder run `npm install` and `npm start`, and open
http://localhost:3000.
