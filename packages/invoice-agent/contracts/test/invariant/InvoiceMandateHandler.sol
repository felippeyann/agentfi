// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {InvoiceMandate} from "../../src/InvoiceMandate.sol";
import {MockTUSD8} from "../mocks/MockTUSD8.sol";

/// @dev 6-decimal tUSD8 stand-in that records, as the token itself sees it, every unit that enters or leaves the vault
///      and who received it. The invariants compare this record with what the handler expected.
contract RecordingTUSD8 is MockTUSD8 {
    address public vault;
    uint256 public totalIn;
    uint256 public totalOut;
    mapping(address => uint256) public outTo;
    address[] internal _recipients;
    mapping(address => bool) internal _seen;

    function setVault(address vault_) external {
        require(vault == address(0), "set once");
        vault = vault_;
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        require(balanceOf[msg.sender] >= amount, "ERC20: transfer amount exceeds balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        if (to == vault && msg.sender != vault) totalIn += amount;
        if (msg.sender == vault && to != vault) {
            totalOut += amount;
            outTo[to] += amount;
            if (!_seen[to]) {
                _seen[to] = true;
                _recipients.push(to);
            }
        }
        return true;
    }

    function recipients() external view returns (address[] memory) {
        return _recipients;
    }
}

/// @dev Drives InvoiceMandate as the operator, the agent(s), a stranger and a funder, across UTC day boundaries, and
///      keeps an independent model (ghost state) of what the vault must allow. Every payInvoice / withdraw attempt is
///      checked against that model: a call that succeeds where the model says it must revert, or the reverse, is
///      recorded as a violation (asserted to be zero by the invariant suite).
contract InvoiceMandateHandler is CommonBase, StdCheats, StdUtils {
    InvoiceMandate public immutable vault;
    RecordingTUSD8 public immutable token;
    address public immutable operator;
    address public immutable stranger;
    address public immutable treasury; // a withdrawTo destination the operator chooses

    address[2] internal _agents;
    address[3] internal _payees;
    bytes32[3] internal _vendors = [bytes32("acme"), bytes32("beta"), bytes32("gamma")];

    // ---- ghost state (the model)
    uint256 public ghostDeposited;
    uint256 public ghostPaid;
    uint256 public ghostWithdrawn;
    mapping(address => uint256) public ghostOutTo;
    mapping(address => bool) public allowedRecipient; // registered payees (at pay time) and operator-chosen addresses

    mapping(uint256 day => uint256) public paidOnDay;
    mapping(uint256 day => uint256) public limitAtLastPayment;
    uint256[] internal _payDays;
    uint256 public maxLimitEver;

    struct Settled {
        uint256 count;
        uint256 amount;
        uint256 capAtSettlement;
        uint256 blockNumber;
        address agent;
        address payTo;
    }

    mapping(bytes32 key => Settled) internal _settled;
    bytes32[] internal _keys;
    mapping(bytes32 key => bool) internal _keyKnown;

    uint256 public violations;
    string public lastViolation;

    // ---- call counters (to see that the run exercised the paths)
    uint256 public paysOk;
    uint256 public paysRefused;
    uint256 public withdrawsOk;
    uint256 public mandatesSet;
    uint256 public dayCrossings;

    constructor(InvoiceMandate vault_, RecordingTUSD8 token_, address operator_) {
        vault = vault_;
        token = token_;
        operator = operator_;
        stranger = makeAddr("stranger");
        treasury = makeAddr("treasury");
        _agents = [makeAddr("agentA"), makeAddr("agentB")];
        _payees = [makeAddr("payA"), makeAddr("payB"), makeAddr("payC")];
        allowedRecipient[operator_] = true;
        allowedRecipient[treasury] = true;
        (,,,,, uint48 maxPerDay,) = vault_.mandate();
        maxLimitEver = maxPerDay;
    }

    // ------------------------------------------------------------------ actions

    /// @dev The agent (or, sometimes, someone else) tries to pay an invoice; ids come from a small pool so that
    ///      duplicates and stale vendor/payee pairs are frequent.
    function payInvoice(uint256 callerSeed, uint256 idSeed, uint256 amountSeed, uint256 staleSeed) external {
        InvoiceMandate.Mandate memory m = _mandate();
        Attempt memory a;
        a.caller = _payer(callerSeed, m.agent);
        (a.vendor, a.payTo) = (m.vendor, m.payTo);
        if (staleSeed % 8 == 0) (a.vendor, a.payTo) = (_vendors[(staleSeed / 8) % 3], _payees[(staleSeed / 24) % 3]);
        a.id = string.concat("INV-", vm.toString(idSeed % 12));
        a.amount = bound(amountSeed, 0, uint256(m.maxPerInvoice) + m.maxPerInvoice / 4 + 1);
        a.key = keccak256(abi.encode(a.id, a.vendor));
        if (!_keyKnown[a.key]) {
            _keyKnown[a.key] = true;
            _keys.push(a.key);
        }
        a.today = block.timestamp / 1 days;
        bool expectOk = _modelAllows(m, a);

        uint256 payeeBefore = token.balanceOf(a.payTo);
        vm.prank(a.caller);
        try vault.payInvoice(a.id, a.vendor, a.payTo, a.amount) {
            paysOk++;
            if (!expectOk) _violate("payInvoice succeeded where the model refuses it");
            _checkPaid(m, a, payeeBefore);
            _recordPaid(m, a);
        } catch {
            paysRefused++;
            if (expectOk) _violate("a payment inside the mandate was refused");
        }
    }

    struct Attempt {
        address caller;
        bytes32 vendor;
        address payTo;
        string id;
        uint256 amount;
        bytes32 key;
        uint256 today;
    }

    function _mandate() internal view returns (InvoiceMandate.Mandate memory m) {
        (m.agent, m.expiresAt, m.paused, m.payTo, m.maxPerInvoice, m.maxPerDay, m.vendor) = vault.mandate();
    }

    /// @dev The model: what the vault must accept, from the mandate and the ghost state only.
    function _modelAllows(InvoiceMandate.Mandate memory m, Attempt memory a) internal view returns (bool) {
        return m.agent != address(0) && a.caller == m.agent && !m.paused && block.timestamp < m.expiresAt
            && a.vendor == m.vendor && a.payTo == m.payTo && a.amount != 0 && a.amount <= m.maxPerInvoice
            && _settled[a.key].count == 0 && paidOnDay[a.today] + a.amount <= m.maxPerDay
            && token.balanceOf(address(vault)) >= a.amount;
    }

    /// @dev (e), (f), (a), (c) restated one by one for a payment that went through.
    function _checkPaid(InvoiceMandate.Mandate memory m, Attempt memory a, uint256 payeeBefore) internal {
        if (a.caller != m.agent || m.agent == address(0)) _violate("(e) paid by a key that is not the agent");
        if (m.paused) _violate("(e) paid while paused");
        if (block.timestamp >= m.expiresAt) _violate("(e) paid at or after the expiry");
        if (a.amount > m.maxPerInvoice) _violate("(f) paid above the per-invoice cap");
        if (paidOnDay[a.today] + a.amount > m.maxPerDay) _violate("(a) paid above the daily limit in force");
        if (a.payTo != m.payTo) _violate("(c) paid someone other than the registered payee");
        if (token.balanceOf(a.payTo) != payeeBefore + a.amount) _violate("(c) the payee was not credited the amount");
    }

    function _recordPaid(InvoiceMandate.Mandate memory m, Attempt memory a) internal {
        Settled storage s = _settled[a.key];
        s.count++;
        (s.amount, s.capAtSettlement, s.blockNumber, s.agent, s.payTo) =
        (a.amount, m.maxPerInvoice, block.number, a.caller, a.payTo);
        if (paidOnDay[a.today] == 0) _payDays.push(a.today);
        paidOnDay[a.today] += a.amount;
        limitAtLastPayment[a.today] = m.maxPerDay;
        ghostPaid += a.amount;
        ghostOutTo[a.payTo] += a.amount;
        allowedRecipient[a.payTo] = true;
    }

    /// @dev Anyone may fund the vault with a plain transfer (operator or a stranger).
    function deposit(uint256 amountSeed, bool fromStranger) external {
        uint256 amount = bound(amountSeed, 1, 300e6);
        address funder = fromStranger ? stranger : operator;
        token.mint(funder, amount);
        vm.prank(funder);
        token.transfer(address(vault), amount);
        ghostDeposited += amount;
    }

    /// @dev withdraw / withdrawTo, mostly by the operator, sometimes by the agent or a stranger (must revert).
    function withdraw(uint256 amountSeed, uint256 callerSeed, bool toTreasury) external {
        uint256 bal = token.balanceOf(address(vault));
        // Mostly up to half the balance (keeps the vault funded); one in eight tries up to 1/8 above the balance.
        uint256 amount = amountSeed % 8 == 0 ? bound(amountSeed, 0, bal + bal / 8 + 1) : bound(amountSeed, 0, bal / 2);
        address caller = _admin(callerSeed);
        address to = toTreasury ? treasury : operator;
        bool expectOk = caller == operator && amount <= bal;

        vm.prank(caller);
        bool ok;
        if (toTreasury) {
            try vault.withdrawTo(to, amount) {
                ok = true;
            } catch {}
        } else {
            try vault.withdraw(amount) {
                ok = true;
            } catch {}
        }
        if (ok != expectOk) {
            _violate(ok ? "(c) withdraw succeeded for a non-operator or above balance" : "withdraw refused");
        }
        if (ok) {
            withdrawsOk++;
            ghostWithdrawn += amount;
            ghostOutTo[to] += amount;
        }
    }

    /// @dev sweep can never move the vault's own token, whoever calls it.
    function sweepVaultToken(uint256 callerSeed) external {
        vm.prank(_admin(callerSeed));
        try vault.sweep(address(token), operator) {
            _violate("(c) sweep moved the vault token");
        } catch {}
    }

    function setMandate(
        uint256 callerSeed,
        uint256 agentSeed,
        uint256 vendorSeed,
        uint256 payeeSeed,
        uint256 capSeed,
        uint256 daySeed,
        uint256 expirySeed
    ) external {
        address caller = _admin(callerSeed);
        address agent = _agents[agentSeed % 2];
        bytes32 v = _vendors[vendorSeed % 3];
        address p = _payees[payeeSeed % 3];
        uint48 cap = uint48(bound(capSeed, 1, 100e6));
        uint48 perDay = uint48(bound(daySeed, cap, 400e6));
        uint40 expiresAt = uint40(block.timestamp + bound(expirySeed, 1 hours, 10 days));

        vm.prank(caller);
        try vault.setMandate(agent, v, p, cap, perDay, expiresAt) {
            if (caller != operator) _violate("setMandate by a non-operator");
            mandatesSet++;
            if (perDay > maxLimitEver) maxLimitEver = perDay;
        } catch {
            if (caller == operator) _violate("a valid setMandate was refused");
        }
    }

    function pause(uint256 callerSeed) external {
        address caller = _admin(callerSeed);
        vm.prank(caller);
        try vault.pause() {
            if (caller != operator) _violate("pause by a non-operator");
        } catch {
            if (caller == operator) _violate("pause refused");
        }
    }

    function unpause(uint256 callerSeed) external {
        address caller = _admin(callerSeed);
        vm.prank(caller);
        try vault.unpause() {
            if (caller != operator) _violate("unpause by a non-operator");
        } catch {
            if (caller == operator) _violate("unpause refused");
        }
    }

    function revokeAgent(uint256 callerSeed) external {
        address caller = _admin(callerSeed);
        (address agent,,,,,,) = vault.mandate();
        vm.prank(caller);
        try vault.revokeAgent() {
            if (caller != operator || agent == address(0)) _violate("revokeAgent succeeded where it must not");
        } catch {
            if (caller == operator && agent != address(0)) _violate("revokeAgent refused");
        }
    }

    /// @dev Moves time forward: often to just before / just after a UTC midnight, otherwise up to 30 hours.
    function warp(uint256 seed) external {
        uint256 nextMidnight = (block.timestamp / 1 days + 1) * 1 days;
        uint256 mode = seed % 4;
        uint256 target;
        if (mode == 0) target = nextMidnight - 1 - bound(seed >> 8, 0, 120);
        else if (mode == 1) target = nextMidnight + bound(seed >> 8, 0, 120);
        else target = block.timestamp + bound(seed >> 8, 1, 30 hours);
        if (target <= block.timestamp) target = block.timestamp + 1;
        if (target / 1 days != block.timestamp / 1 days) dayCrossings++;
        vm.warp(target);
        vm.roll(block.number + 1);
    }

    // ------------------------------------------------------------------ views for the invariants

    function payDays() external view returns (uint256[] memory) {
        return _payDays;
    }

    function keys() external view returns (bytes32[] memory) {
        return _keys;
    }

    function settled(bytes32 key) external view returns (Settled memory) {
        return _settled[key];
    }

    // ------------------------------------------------------------------ helpers

    /// @dev 85% the current agent (agentA if revoked), then the other agent, the operator, a stranger (5% each).
    function _payer(uint256 seed, address agent) internal view returns (address) {
        uint256 r = seed % 20;
        address current = agent == address(0) ? _agents[0] : agent;
        if (r < 17) return current;
        if (r == 17) return current == _agents[0] ? _agents[1] : _agents[0];
        if (r == 18) return operator;
        return stranger;
    }

    /// @dev 75% the operator, then the agent or a stranger.
    function _admin(uint256 seed) internal view returns (address) {
        uint256 r = seed % 8;
        if (r < 6) return operator;
        if (r == 6) return _agents[seed % 2];
        return stranger;
    }

    function _violate(string memory why) internal {
        violations++;
        lastViolation = why;
    }
}
