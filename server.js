const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, "public")));

app.get("/health", (req, res) => {
  res.status(200).send("CMA Academy is running");
});

app.listen(PORT, () => {
  console.log(`CMA Academy running on port ${PORT}`);
});
{
  "name": "cma-academy",
  "version": "1.0.0",
  "private": true,
  "scripts": {
    "start": "node server.js"
  },
  "dependencies": {
    "express": "4.21.2",
    "openai": "^5.0.0",
    "google-auth-library": "^10.0.0"
  },
  "engines": {
    "node": ">=20"
  }
}