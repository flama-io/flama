const axios = require("axios");

const api = axios.create({ timeout: 1000 });

exports.load = async (url) => (await api.get(url)).data;
