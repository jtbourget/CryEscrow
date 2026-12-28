require("@nomicfoundation/hardhat-toolbox");

const { DEPLOYER_KEY, BASE_RPC_URL, BASE_SEPOLIA_RPC_URL, BASESCAN_API_KEY } = process.env;
const accounts = DEPLOYER_KEY ? [DEPLOYER_KEY] : [];

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    compilers: [
      { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun" } },
    ],
  },
  networks: {
    hardhat: { hardfork: "cancun" },
    baseSepolia: { url: BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org", chainId: 84532, accounts },
    base: { url: BASE_RPC_URL || "https://mainnet.base.org", chainId: 8453, accounts },
  },
  etherscan: { apiKey: BASESCAN_API_KEY || "" },
  sourcify: { enabled: true },
};
