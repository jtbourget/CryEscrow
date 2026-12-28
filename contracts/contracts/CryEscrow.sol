// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {VRFConsumerBaseV2Plus} from "@chainlink/contracts/src/v0.8/vrf/VRFConsumerBaseV2Plus.sol";
import {VRFV2PlusClient} from "@chainlink/contracts/src/v0.8/vrf/libraries/VRFV2PlusClient.sol";

/// @title Cry Escrow — "Everybody cries when they get ghosted. Lock the deal first."
/// @notice USDC escrow for creator / freelancer deals made in DMs.
///  1. Buyer creates a deal (price, deadline, deliverables) and locks USDC.
///  2. Seller accepts by locking a CRY bond, then delivers with evidence.
///  3. Buyer approves -> release. Buyer silent -> anyone can release after the review window.
///  4. Disagreement -> reviewers drawn by Chainlink VRF from the staked pool vote with
///     commit-reveal. The losing side may appeal once to a bigger, fresh panel.
///
/// Safety properties (see docs/SECURITY.md):
///  - The owner can never move escrowed USDC, bonds, stakes or owed balances.
///  - Fees, bond-slash and dispute fees are snapshotted per deal; later parameter changes
///    never touch existing deals.
///  - Payouts push when possible and fall back to a pull balance (e.g. USDC-blacklisted
///    recipient), so one bad address can never lock the other party's funds.
///  - Pausing only blocks new deals and acceptances. Delivery, release, refunds, disputes
///    and withdrawals always work.
///  - If no panel can be drawn within `maxDrawDelay`, the dispute resolves without jurors.
contract CryEscrow is VRFConsumerBaseV2Plus, ReentrancyGuard, Pausable {
    using SafeERC20 for IERC20;

    // ================================================================ types

    enum Status { None, Open, Active, Delivered, Disputed, Released, Refunded, Split, Cancelled }
    enum Ruling { None, Seller, Buyer, Split }

    struct Deal {
        address buyer;
        address seller;       // address(0) = open link, first to accept becomes seller
        uint128 amount;       // USDC
        uint128 bond;         // CRY the seller must lock
        uint64 deadline;      // delivery deadline
        uint64 reviewWindow;  // seconds the buyer has to review after delivery
        uint64 deliveredAt;
        uint16 feeBps;        // snapshotted at accept
        uint16 bondSlashBps;  // snapshotted at create
        Status status;
        uint8 round;          // 0 = no dispute, 1 = first panel, 2 = appeal panel
        uint96 disputeFee;    // snapshotted at create
        uint96 appealFee;     // snapshotted at create
        bytes32 termsHash;    // keccak256(terms)
        string terms;         // canonical terms JSON, stored on-chain so no external storage is needed
        string evidenceURI;
    }

    struct Round {
        address[] jurors;
        address opener;
        uint64 openedAt;
        uint64 lastRequestAt;
        uint64 commitEnd;
        uint64 revealEnd;
        uint64 appealEnd;
        uint32 commits;
        uint32 sellerVotes;
        uint32 buyerVotes;
        uint256 requestId;
        uint256 feePool;
        Ruling ruling;
        bool tallied;
    }

    // ================================================================ constants & bounds

    uint16 private constant BPS = 10_000;
    uint8 public constant FIRST_PANEL = 3;
    uint8 public constant APPEAL_PANEL = 5;
    uint8 private constant APPEAL_ROUND = 2;
    uint16 public constant MAX_FEE_BPS = 500;          // fee can never exceed 5%
    uint64 public constant MIN_PHASE = 12 hours;
    uint64 public constant MAX_PHASE = 14 days;
    uint256 private constant MAX_URI = 512;
    uint256 private constant MAX_TERMS = 2048;

    // ================================================================ config

    IERC20 public immutable usdc;
    IERC20 public immutable cry;
    address public treasury;
    address public guardian;      // may pause only (fast emergency brake while owner is timelocked)

    uint16 public feeBps = 200;            // 2% per completed deal
    uint16 public stakerFeeBps = 100;      // 1% when buyer or seller stakes >= discountThreshold
    uint16 public bondSlashBps = 5000;     // share of seller bond paid to buyer on ghost / lost dispute
    uint16 public jurorSlashBps = 1000;    // share of minReviewerStake slashed from incoherent jurors
    uint256 public discountThreshold = 1_000e18;
    uint256 public minReviewerStake = 5_000e18;
    uint96 public disputeFee = 25e6;
    uint96 public appealFee = 50e6;
    uint128 public minDealAmount = 10e6;
    uint128 public maxDealAmount = 5_000e6; // guarded launch cap, raise as confidence grows

    uint64 public commitPeriod = 2 days;
    uint64 public revealPeriod = 1 days;
    uint64 public appealPeriod = 2 days;
    uint64 public unstakeCooldown = 7 days;
    uint64 public maxDrawDelay = 7 days;   // no panel by then -> resolve without jurors
    uint64 public redrawDelay = 1 hours;

    // Chainlink VRF v2.5
    bytes32 public vrfKeyHash;
    uint256 public vrfSubId;
    uint32 public vrfCallbackGas = 1_000_000;
    uint16 public vrfConfirmations = 3;
    bool public vrfNativePayment;

    // ================================================================ state

    uint256 public dealCount;
    mapping(uint256 => Deal) public deals;
    mapping(uint256 => mapping(uint8 => Round)) internal rounds;
    mapping(uint256 => mapping(uint8 => mapping(address => bytes32))) public commitments;
    mapping(uint256 => mapping(uint8 => mapping(address => Ruling))) public votes;
    mapping(uint256 => uint256) public vrfRequestDeal; // requestId => dealId

    mapping(address => uint256) public staked;
    mapping(address => uint256) public activeCases;
    mapping(address => uint64) public unlockAt;        // stake lock (cooldown after stake / leaving pool)
    mapping(address => uint256) public usdcOwed;       // pull balances
    mapping(address => uint256) public cryOwed;

    mapping(address => uint256[]) private _userDeals;  // deals where the user is buyer or seller
    mapping(address => uint256[]) private _juryCases;  // deals where the user sat on a panel

    address[] public reviewerPool;
    mapping(address => uint256) private poolIndex;     // index + 1; 0 = not in pool

    // Accounting (for invariants, monitoring and safe rescue)
    uint256 public usdcEscrowed;   // deal amounts + undistributed dispute fees
    uint256 public usdcOwedTotal;
    uint256 public protocolUsdc;
    uint256 public cryBonded;
    uint256 public cryStakedTotal;
    uint256 public cryOwedTotal;

    // ================================================================ events

    event DealCreated(uint256 indexed id, address indexed buyer, address indexed seller, uint256 amount, uint256 bond, uint64 deadline, uint64 reviewWindow, bytes32 termsHash);
    event DealAccepted(uint256 indexed id, address indexed seller, uint16 feeBps);
    event DealCancelled(uint256 indexed id);
    event Delivered(uint256 indexed id, string evidenceURI);
    event Released(uint256 indexed id, uint256 toSeller, uint256 fee);
    event Refunded(uint256 indexed id, uint256 toBuyer, uint256 bondSlashed);
    event SplitPaid(uint256 indexed id, uint256 toBuyer, uint256 toSeller, uint256 fee);
    event DisputeOpened(uint256 indexed id, uint8 round, address indexed opener, string reasonURI);
    event DrawRequested(uint256 indexed id, uint8 round, uint256 requestId);
    event JurorsDrawn(uint256 indexed id, uint8 round, address[] jurors, uint64 commitEnd, uint64 revealEnd);
    event DrawFailed(uint256 indexed id, uint8 round);
    event VoteCommitted(uint256 indexed id, uint8 round, address indexed juror);
    event VoteRevealed(uint256 indexed id, uint8 round, address indexed juror, Ruling ruling);
    event RoundTallied(uint256 indexed id, uint8 round, Ruling ruling);
    event StalledResolved(uint256 indexed id, uint8 round);
    event Staked(address indexed user, uint256 amount);
    event Unstaked(address indexed user, uint256 amount);
    event ReviewerJoined(address indexed user);
    event ReviewerLeft(address indexed user);
    event JurorSlashed(address indexed juror, uint256 amount);
    event Credited(address indexed token, address indexed to, uint256 amount);
    event Withdrawn(address indexed user, uint256 usdcAmount, uint256 cryAmount);
    event ParamsChanged();

    error NotAllowed();
    error BadState();
    error BadParams();
    error TooEarly();
    error TooLate();
    error AmountOutOfRange();

    constructor(
        IERC20 _usdc,
        IERC20 _cry,
        address _treasury,
        address _vrfCoordinator,
        bytes32 _keyHash,
        uint256 _subId
    ) VRFConsumerBaseV2Plus(_vrfCoordinator) {
        if (address(_usdc) == address(0) || address(_cry) == address(0) || _treasury == address(0)) revert BadParams();
        usdc = _usdc;
        cry = _cry;
        treasury = _treasury;
        vrfKeyHash = _keyHash;
        vrfSubId = _subId;
    }

    // ================================================================ deals

    /// @notice Create a deal link and lock the USDC in one transaction.
    function createDeal(
        address seller,
        uint128 amount,
        uint128 bond,
        uint64 deadline,
        uint64 reviewWindow,
        string calldata terms
    ) external nonReentrant whenNotPaused returns (uint256 id) {
        if (amount < minDealAmount || amount > maxDealAmount) revert AmountOutOfRange();
        if (deadline <= block.timestamp || deadline > block.timestamp + 180 days) revert BadParams();
        if (reviewWindow < 1 days || reviewWindow > 30 days) revert BadParams();
        if (seller == msg.sender || bytes(terms).length == 0 || bytes(terms).length > MAX_TERMS) revert BadParams();

        id = ++dealCount;
        Deal storage d = deals[id];
        d.buyer = msg.sender;
        d.seller = seller;
        d.amount = amount;
        d.bond = bond;
        d.deadline = deadline;
        d.reviewWindow = reviewWindow;
        d.bondSlashBps = bondSlashBps;
        d.disputeFee = disputeFee;
        d.appealFee = appealFee;
        bytes32 termsHash = keccak256(bytes(terms));
        d.termsHash = termsHash;
        d.terms = terms;
        d.status = Status.Open;
        _userDeals[msg.sender].push(id);
        if (seller != address(0)) _userDeals[seller].push(id);

        usdcEscrowed += amount;
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit DealCreated(id, msg.sender, seller, amount, bond, deadline, reviewWindow, termsHash);
    }

    /// @notice Buyer can pull the money back while nobody has accepted.
    function cancel(uint256 id) external nonReentrant {
        Deal storage d = deals[id];
        if (msg.sender != d.buyer) revert NotAllowed();
        if (d.status != Status.Open) revert BadState();
        d.status = Status.Cancelled;
        usdcEscrowed -= d.amount;
        _sendOrCredit(usdc, d.buyer, d.amount);
        emit DealCancelled(id);
    }

    /// @notice Seller accepts the terms and locks their CRY bond. `termsHash` must match what the
    ///         seller saw, so a buyer can't front-run with different terms.
    function accept(uint256 id, bytes32 termsHash) external nonReentrant whenNotPaused {
        Deal storage d = deals[id];
        if (d.status != Status.Open) revert BadState();
        if (block.timestamp > d.deadline) revert TooLate();
        if (termsHash != d.termsHash) revert BadParams();
        if (d.seller == address(0)) {
            if (msg.sender == d.buyer) revert NotAllowed();
            d.seller = msg.sender;
            _userDeals[msg.sender].push(id);
        } else if (msg.sender != d.seller) {
            revert NotAllowed();
        }
        d.status = Status.Active;
        d.feeBps = feeFor(d.buyer, d.seller);
        if (d.bond > 0) {
            cryBonded += d.bond;
            cry.safeTransferFrom(msg.sender, address(this), d.bond);
        }
        emit DealAccepted(id, msg.sender, d.feeBps);
    }

    function deliver(uint256 id, string calldata evidenceURI) external nonReentrant {
        Deal storage d = deals[id];
        if (msg.sender != d.seller) revert NotAllowed();
        if (d.status != Status.Active) revert BadState();
        if (block.timestamp > d.deadline) revert TooLate();
        if (bytes(evidenceURI).length == 0 || bytes(evidenceURI).length > MAX_URI) revert BadParams();
        d.status = Status.Delivered;
        d.deliveredAt = uint64(block.timestamp);
        d.evidenceURI = evidenceURI;
        emit Delivered(id, evidenceURI);
    }

    /// @notice Buyer is happy (can also approve early, before formal delivery).
    function approve(uint256 id) external nonReentrant {
        Deal storage d = deals[id];
        if (msg.sender != d.buyer) revert NotAllowed();
        if (d.status != Status.Active && d.status != Status.Delivered) revert BadState();
        _payRuling(id, Ruling.Seller);
    }

    /// @notice Buyer went quiet: anyone can release once the review window has passed.
    function claimAfterReview(uint256 id) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Delivered) revert BadState();
        if (block.timestamp < uint256(d.deliveredAt) + d.reviewWindow) revert TooEarly();
        _payRuling(id, Ruling.Seller);
    }

    /// @notice Seller ghosted: deadline passed with no delivery. Buyer gets refund + part of the bond.
    function refundGhosted(uint256 id) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Active) revert BadState();
        if (block.timestamp <= d.deadline) revert TooEarly();
        _payRuling(id, Ruling.Buyer);
    }

    // ================================================================ disputes

    /// @notice Either party can dispute a delivery during the review window.
    function openDispute(uint256 id, string calldata reasonURI) external nonReentrant {
        Deal storage d = deals[id];
        if (msg.sender != d.buyer && msg.sender != d.seller) revert NotAllowed();
        if (d.status != Status.Delivered) revert BadState();
        if (block.timestamp >= uint256(d.deliveredAt) + d.reviewWindow) revert TooLate();
        if (bytes(reasonURI).length > MAX_URI) revert BadParams();
        d.status = Status.Disputed;
        _openRound(id, 1, d.disputeFee, reasonURI);
    }

    /// @notice The losing side (either side after a split) may appeal once.
    function appeal(uint256 id, string calldata reasonURI) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Disputed || d.round != 1) revert BadState();
        Round storage r = rounds[id][1];
        if (!r.tallied) revert BadState();
        if (block.timestamp >= r.appealEnd) revert TooLate();
        if (bytes(reasonURI).length > MAX_URI) revert BadParams();
        bool loser = (r.ruling == Ruling.Seller && msg.sender == d.buyer)
            || (r.ruling == Ruling.Buyer && msg.sender == d.seller)
            || (r.ruling == Ruling.Split && (msg.sender == d.buyer || msg.sender == d.seller));
        if (!loser) revert NotAllowed();
        _openRound(id, APPEAL_ROUND, d.appealFee, reasonURI);
    }

    /// @notice Ask VRF again if the last draw failed (pool too small) or the callback never came.
    function requestRedraw(uint256 id) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Disputed) revert BadState();
        Round storage r = rounds[id][d.round];
        if (r.jurors.length != 0) revert BadState();
        if (block.timestamp < r.lastRequestAt + redrawDelay) revert TooEarly();
        _requestDraw(id, d.round, r);
    }

    /// @notice If no panel could be drawn for `maxDrawDelay`, resolve without jurors:
    ///         first round -> 50/50 split; appeal -> the first ruling stands. Fee is refunded.
    function resolveStalled(uint256 id) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Disputed) revert BadState();
        uint8 rn = d.round;
        Round storage r = rounds[id][rn];
        if (r.jurors.length != 0) revert BadState();
        if (block.timestamp < r.openedAt + maxDrawDelay) revert TooEarly();
        r.tallied = true;
        uint256 fee = r.feePool;
        r.feePool = 0;
        usdcEscrowed -= fee;
        _sendOrCredit(usdc, r.opener, fee);
        emit StalledResolved(id, rn);
        _payRuling(id, rn == 1 ? Ruling.Split : rounds[id][1].ruling);
    }

    /// @notice Juror commits keccak256(abi.encode(dealId, round, juror, ruling, salt)).
    function commitVote(uint256 id, bytes32 commitment) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Disputed) revert BadState();
        uint8 rn = d.round;
        Round storage r = rounds[id][rn];
        if (r.jurors.length == 0 || r.tallied) revert BadState();
        if (block.timestamp >= r.commitEnd) revert TooLate();
        if (!_isJuror(r.jurors, msg.sender)) revert NotAllowed();
        if (commitments[id][rn][msg.sender] != bytes32(0) || commitment == bytes32(0)) revert BadState();
        commitments[id][rn][msg.sender] = commitment;
        r.commits++;
        emit VoteCommitted(id, rn, msg.sender);
    }

    /// @notice Reveal after the commit phase ends (or once every juror has committed).
    function revealVote(uint256 id, Ruling ruling, bytes32 salt) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Disputed) revert BadState();
        uint8 rn = d.round;
        Round storage r = rounds[id][rn];
        if (r.jurors.length == 0 || r.tallied) revert BadState();
        if (block.timestamp < r.commitEnd && r.commits < r.jurors.length) revert TooEarly();
        if (block.timestamp >= r.revealEnd) revert TooLate();
        if (ruling != Ruling.Seller && ruling != Ruling.Buyer) revert BadParams();
        if (votes[id][rn][msg.sender] != Ruling.None) revert BadState();
        if (keccak256(abi.encode(id, rn, msg.sender, ruling, salt)) != commitments[id][rn][msg.sender]) revert NotAllowed();
        votes[id][rn][msg.sender] = ruling;
        if (ruling == Ruling.Seller) r.sellerVotes++;
        else r.buyerVotes++;
        emit VoteRevealed(id, rn, msg.sender, ruling);
    }

    /// @notice Count votes once all jurors revealed or the reveal phase ended.
    ///         Coherent jurors split the fee + slashed stake; incoherent / absent jurors are slashed.
    function tally(uint256 id) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Disputed) revert BadState();
        uint8 rn = d.round;
        Round storage r = rounds[id][rn];
        uint256 n = r.jurors.length;
        if (n == 0 || r.tallied) revert BadState();
        if (block.timestamp < r.revealEnd && r.sellerVotes + r.buyerVotes < n) revert TooEarly();

        Ruling ruling = r.sellerVotes > r.buyerVotes ? Ruling.Seller
            : r.buyerVotes > r.sellerVotes ? Ruling.Buyer
            : Ruling.Split;
        r.ruling = ruling;
        r.tallied = true;

        uint256 slashUnit = (minReviewerStake * jurorSlashBps) / BPS;
        uint256 slashPot;
        uint256 coherent;
        for (uint256 i; i < n; ++i) {
            address j = r.jurors[i];
            activeCases[j]--;
            if (_coherent(votes[id][rn][j], ruling)) {
                coherent++;
            } else {
                uint256 s = slashUnit > staked[j] ? staked[j] : slashUnit;
                staked[j] -= s;
                cryStakedTotal -= s;
                slashPot += s;
                emit JurorSlashed(j, s);
                if (staked[j] < minReviewerStake) _removeFromPool(j);
            }
        }

        uint256 fee = r.feePool;
        r.feePool = 0;
        usdcEscrowed -= fee;
        if (coherent == 0) {
            protocolUsdc += fee;
            _creditCry(treasury, slashPot);
        } else {
            uint256 feeShare = fee / coherent;
            uint256 cryShare = slashPot / coherent;
            protocolUsdc += fee - feeShare * coherent;
            _creditCry(treasury, slashPot - cryShare * coherent);
            for (uint256 i; i < n; ++i) {
                address j = r.jurors[i];
                if (_coherent(votes[id][rn][j], ruling)) {
                    usdcOwed[j] += feeShare;
                    usdcOwedTotal += feeShare;
                    staked[j] += cryShare;
                    cryStakedTotal += cryShare;
                }
            }
        }
        emit RoundTallied(id, rn, ruling);

        if (rn == APPEAL_ROUND) {
            _payRuling(id, ruling); // appeal ruling is final
        } else {
            r.appealEnd = uint64(block.timestamp) + appealPeriod;
        }
    }

    /// @notice Execute a first-round ruling once the appeal window closes unchallenged.
    function finalize(uint256 id) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Disputed || d.round != 1) revert BadState();
        Round storage r = rounds[id][1];
        if (!r.tallied) revert BadState();
        if (block.timestamp < r.appealEnd) revert TooEarly();
        _payRuling(id, r.ruling);
    }

    // ================================================================ staking

    function stake(uint256 amount) external nonReentrant {
        if (amount == 0) revert BadParams();
        staked[msg.sender] += amount;
        cryStakedTotal += amount;
        // Fresh stake is locked, so it can't be flash-staked for a fee discount or a jury seat.
        uint64 lock = uint64(block.timestamp) + unstakeCooldown;
        if (lock > unlockAt[msg.sender]) unlockAt[msg.sender] = lock;
        cry.safeTransferFrom(msg.sender, address(this), amount);
        emit Staked(msg.sender, amount);
    }

    function unstake(uint256 amount) external nonReentrant {
        if (activeCases[msg.sender] != 0 || poolIndex[msg.sender] != 0) revert NotAllowed();
        if (block.timestamp < unlockAt[msg.sender]) revert TooEarly();
        if (amount == 0 || amount > staked[msg.sender]) revert BadParams();
        staked[msg.sender] -= amount;
        cryStakedTotal -= amount;
        cry.safeTransfer(msg.sender, amount);
        emit Unstaked(msg.sender, amount);
    }

    function joinReviewers() external nonReentrant {
        if (staked[msg.sender] < minReviewerStake) revert BadParams();
        if (poolIndex[msg.sender] != 0) revert BadState();
        reviewerPool.push(msg.sender);
        poolIndex[msg.sender] = reviewerPool.length;
        emit ReviewerJoined(msg.sender);
    }

    function leaveReviewers() external nonReentrant {
        if (poolIndex[msg.sender] == 0) revert BadState();
        _removeFromPool(msg.sender);
        unlockAt[msg.sender] = uint64(block.timestamp) + unstakeCooldown;
    }

    /// @notice Pull anything credited to you (juror fees, or payouts a direct transfer couldn't deliver).
    function withdraw() external nonReentrant {
        uint256 u = usdcOwed[msg.sender];
        uint256 c = cryOwed[msg.sender];
        if (u == 0 && c == 0) revert BadParams();
        usdcOwed[msg.sender] = 0;
        cryOwed[msg.sender] = 0;
        usdcOwedTotal -= u;
        cryOwedTotal -= c;
        if (u > 0) usdc.safeTransfer(msg.sender, u);
        if (c > 0) cry.safeTransfer(msg.sender, c);
        emit Withdrawn(msg.sender, u, c);
    }

    // ================================================================ admin (owner = timelocked multisig)

    function sweepProtocolFees() external nonReentrant {
        uint256 amt = protocolUsdc;
        protocolUsdc = 0;
        usdc.safeTransfer(treasury, amt);
    }

    function pause() external {
        if (msg.sender != owner() && msg.sender != guardian) revert NotAllowed();
        _pause();
    }

    function setGuardian(address g) external onlyOwner {
        guardian = g;
        emit ParamsChanged();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function setTreasury(address t) external onlyOwner {
        if (t == address(0)) revert BadParams();
        treasury = t;
        emit ParamsChanged();
    }

    /// @dev Only affects deals created / accepted afterwards.
    function setFees(uint16 _feeBps, uint16 _stakerFeeBps, uint96 _disputeFee, uint96 _appealFee) external onlyOwner {
        if (_feeBps > MAX_FEE_BPS || _stakerFeeBps > _feeBps) revert BadParams();
        if (_disputeFee > 500e6 || _appealFee > 1_000e6) revert BadParams();
        feeBps = _feeBps;
        stakerFeeBps = _stakerFeeBps;
        disputeFee = _disputeFee;
        appealFee = _appealFee;
        emit ParamsChanged();
    }

    function setLimits(uint128 _min, uint128 _max) external onlyOwner {
        if (_min == 0 || _min > _max) revert BadParams();
        minDealAmount = _min;
        maxDealAmount = _max;
        emit ParamsChanged();
    }

    function setStakeParams(uint256 _discountThreshold, uint256 _minReviewerStake, uint16 _jurorSlashBps, uint16 _bondSlashBps) external onlyOwner {
        if (_jurorSlashBps > 2_000 || _bondSlashBps > BPS || _minReviewerStake == 0) revert BadParams();
        discountThreshold = _discountThreshold;
        minReviewerStake = _minReviewerStake;
        jurorSlashBps = _jurorSlashBps;
        bondSlashBps = _bondSlashBps;
        emit ParamsChanged();
    }

    function setPeriods(uint64 _commit, uint64 _reveal, uint64 _appeal, uint64 _cooldown, uint64 _maxDrawDelay) external onlyOwner {
        if (_commit < MIN_PHASE || _commit > MAX_PHASE || _reveal < MIN_PHASE || _reveal > MAX_PHASE) revert BadParams();
        if (_appeal < MIN_PHASE || _appeal > MAX_PHASE || _cooldown < 1 days || _cooldown > 30 days) revert BadParams();
        if (_maxDrawDelay < 1 days || _maxDrawDelay > 30 days) revert BadParams();
        commitPeriod = _commit;
        revealPeriod = _reveal;
        appealPeriod = _appeal;
        unstakeCooldown = _cooldown;
        maxDrawDelay = _maxDrawDelay;
        emit ParamsChanged();
    }

    function setVrfConfig(bytes32 keyHash, uint256 subId, uint32 callbackGas, uint16 confirmations, bool nativePayment) external onlyOwner {
        if (callbackGas < 300_000 || confirmations == 0) revert BadParams();
        vrfKeyHash = keyHash;
        vrfSubId = subId;
        vrfCallbackGas = callbackGas;
        vrfConfirmations = confirmations;
        vrfNativePayment = nativePayment;
        emit ParamsChanged();
    }

    /// @notice Recover tokens sent here by mistake. Can never touch user funds.
    function rescue(IERC20 token, address to) external onlyOwner nonReentrant {
        uint256 bal = token.balanceOf(address(this));
        uint256 reserved;
        if (address(token) == address(usdc)) reserved = usdcEscrowed + usdcOwedTotal + protocolUsdc;
        else if (address(token) == address(cry)) reserved = cryBonded + cryStakedTotal + cryOwedTotal;
        if (bal <= reserved) revert BadParams();
        token.safeTransfer(to, bal - reserved);
    }

    // ================================================================ views

    function getRound(uint256 id, uint8 rn) external view returns (
        address[] memory jurors,
        address opener,
        uint64 commitEnd,
        uint64 revealEnd,
        uint64 appealEnd,
        uint32 commits,
        uint32 sellerVotes,
        uint32 buyerVotes,
        uint256 feePool,
        Ruling ruling,
        bool tallied
    ) {
        Round storage r = rounds[id][rn];
        return (r.jurors, r.opener, r.commitEnd, r.revealEnd, r.appealEnd, r.commits, r.sellerVotes, r.buyerVotes, r.feePool, r.ruling, r.tallied);
    }

    function roundTiming(uint256 id, uint8 rn) external view returns (uint64 openedAt, uint64 lastRequestAt, uint256 requestId) {
        Round storage r = rounds[id][rn];
        return (r.openedAt, r.lastRequestAt, r.requestId);
    }

    function dealsOf(address user) external view returns (uint256[] memory) {
        return _userDeals[user];
    }

    function casesOf(address user) external view returns (uint256[] memory) {
        return _juryCases[user];
    }

    function reviewerCount() external view returns (uint256) {
        return reviewerPool.length;
    }

    function isReviewer(address a) external view returns (bool) {
        return poolIndex[a] != 0;
    }

    function feeFor(address buyer, address seller) public view returns (uint16) {
        return (staked[buyer] >= discountThreshold || staked[seller] >= discountThreshold) ? stakerFeeBps : feeBps;
    }

    /// @notice Helper for UIs: the commitment a juror should submit.
    function commitmentFor(uint256 id, uint8 rn, address juror, Ruling ruling, bytes32 salt) external pure returns (bytes32) {
        return keccak256(abi.encode(id, rn, juror, ruling, salt));
    }

    // ================================================================ VRF

    function fulfillRandomWords(uint256 requestId, uint256[] calldata randomWords) internal override {
        uint256 id = vrfRequestDeal[requestId];
        if (id == 0) return;
        delete vrfRequestDeal[requestId];
        Deal storage d = deals[id];
        uint8 rn = d.round;
        Round storage r = rounds[id][rn];
        // Ignore stale callbacks (superseded by a redraw, or round already resolved).
        if (d.status != Status.Disputed || r.requestId != requestId || r.jurors.length != 0 || r.tallied) return;

        uint8 size = rn == APPEAL_ROUND ? APPEAL_PANEL : FIRST_PANEL;
        address[] memory picked = _pick(id, rn, size, d.buyer, d.seller, randomWords[0]);
        if (picked.length < size) {
            emit DrawFailed(id, rn);
            return;
        }
        for (uint256 i; i < size; ++i) {
            r.jurors.push(picked[i]);
            activeCases[picked[i]]++;
            _juryCases[picked[i]].push(id);
        }
        r.commitEnd = uint64(block.timestamp) + commitPeriod;
        r.revealEnd = r.commitEnd + revealPeriod;
        emit JurorsDrawn(id, rn, picked, r.commitEnd, r.revealEnd);
    }

    // ================================================================ internals

    function _openRound(uint256 id, uint8 rn, uint256 fee, string calldata reasonURI) internal {
        Deal storage d = deals[id];
        d.round = rn;
        Round storage r = rounds[id][rn];
        r.opener = msg.sender;
        r.openedAt = uint64(block.timestamp);
        r.feePool = fee;
        usdcEscrowed += fee;
        if (fee > 0) usdc.safeTransferFrom(msg.sender, address(this), fee);
        emit DisputeOpened(id, rn, msg.sender, reasonURI);
        _requestDraw(id, rn, r);
    }

    function _requestDraw(uint256 id, uint8 rn, Round storage r) internal {
        uint256 requestId = s_vrfCoordinator.requestRandomWords(
            VRFV2PlusClient.RandomWordsRequest({
                keyHash: vrfKeyHash,
                subId: vrfSubId,
                requestConfirmations: vrfConfirmations,
                callbackGasLimit: vrfCallbackGas,
                numWords: 1,
                extraArgs: VRFV2PlusClient._argsToBytes(VRFV2PlusClient.ExtraArgsV1({nativePayment: vrfNativePayment}))
            })
        );
        if (r.requestId != 0) delete vrfRequestDeal[r.requestId];
        r.requestId = requestId;
        r.lastRequestAt = uint64(block.timestamp);
        vrfRequestDeal[requestId] = id;
        emit DrawRequested(id, rn, requestId);
    }

    /// @dev Pure selection over the current pool. Returns fewer than `size` if it can't fill the panel.
    function _pick(uint256 id, uint8 rn, uint8 size, address buyer, address seller, uint256 seed)
        internal
        view
        returns (address[] memory out)
    {
        out = new address[](size);
        uint256 poolLen = reviewerPool.length;
        uint256 found;
        if (poolLen == 0) {
            assembly { mstore(out, 0) }
            return out;
        }
        address[] storage prev = rounds[id][1].jurors;
        uint256 maxTries = uint256(size) * 20;
        for (uint256 t; t < maxTries && found < size; ++t) {
            address c = reviewerPool[uint256(keccak256(abi.encode(seed, t))) % poolLen];
            if (c == buyer || c == seller) continue;
            bool dup;
            for (uint256 k; k < found; ++k) if (out[k] == c) { dup = true; break; }
            if (dup) continue;
            if (rn == APPEAL_ROUND && _isJuror(prev, c)) continue; // fresh eyes on appeal
            out[found++] = c;
        }
        assembly { mstore(out, found) }
    }

    function _isJuror(address[] storage jurors, address a) internal view returns (bool) {
        uint256 n = jurors.length;
        for (uint256 i; i < n; ++i) if (jurors[i] == a) return true;
        return false;
    }

    function _coherent(Ruling v, Ruling ruling) internal pure returns (bool) {
        return v != Ruling.None && (ruling == Ruling.Split || v == ruling);
    }

    function _removeFromPool(address a) internal {
        uint256 idx = poolIndex[a];
        if (idx == 0) return;
        address last = reviewerPool[reviewerPool.length - 1];
        reviewerPool[idx - 1] = last;
        poolIndex[last] = idx;
        reviewerPool.pop();
        poolIndex[a] = 0;
        emit ReviewerLeft(a);
    }

    function _creditCry(address to, uint256 amt) internal {
        if (amt == 0) return;
        cryOwed[to] += amt;
        cryOwedTotal += amt;
        emit Credited(address(cry), to, amt);
    }

    /// @dev Try a direct transfer; if the token refuses (blacklist, paused token, weird return),
    ///      credit a pull balance instead so the rest of the settlement still goes through.
    function _sendOrCredit(IERC20 token, address to, uint256 amt) internal {
        if (amt == 0) return;
        (bool ok, bytes memory ret) = address(token).call(abi.encodeCall(IERC20.transfer, (to, amt)));
        if (ok && (ret.length == 0 ? address(token).code.length > 0 : abi.decode(ret, (bool)))) return;
        if (address(token) == address(usdc)) {
            usdcOwed[to] += amt;
            usdcOwedTotal += amt;
        } else {
            cryOwed[to] += amt;
            cryOwedTotal += amt;
        }
        emit Credited(address(token), to, amt);
    }

    /// @dev Moves USDC + bond according to a ruling. State is final before any transfer.
    function _payRuling(uint256 id, Ruling ruling) internal {
        Deal storage d = deals[id];
        uint256 amount = d.amount;
        uint256 bond = d.status == Status.Open ? 0 : d.bond;
        usdcEscrowed -= amount;
        cryBonded -= bond;

        if (ruling == Ruling.Seller) {
            d.status = Status.Released;
            uint256 fee = (amount * d.feeBps) / BPS;
            protocolUsdc += fee;
            _sendOrCredit(usdc, d.seller, amount - fee);
            _sendOrCredit(cry, d.seller, bond);
            emit Released(id, amount - fee, fee);
        } else if (ruling == Ruling.Buyer) {
            d.status = Status.Refunded;
            uint256 slashed = (bond * d.bondSlashBps) / BPS;
            _sendOrCredit(usdc, d.buyer, amount);
            _sendOrCredit(cry, d.buyer, slashed);
            _sendOrCredit(cry, d.seller, bond - slashed);
            emit Refunded(id, amount, slashed);
        } else {
            d.status = Status.Split;
            uint256 half = amount / 2;
            uint256 sellerGross = amount - half;
            uint256 fee = (sellerGross * d.feeBps) / BPS;
            protocolUsdc += fee;
            _sendOrCredit(usdc, d.buyer, half);
            _sendOrCredit(usdc, d.seller, sellerGross - fee);
            _sendOrCredit(cry, d.seller, bond);
            emit SplitPaid(id, half, sellerGross - fee, fee);
        }
    }
}
