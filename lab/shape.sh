#!/bin/sh
# Args are (destination IPv4, positive one-way delay in ms) pairs, then -- command...
# Band 1 (prio default, priomap all zero) stays undelayed for bootstrap/DNS and any
# unlisted destination. Each distinct delay gets one netem band (2, 3, ...), so any
# number of destinations with the same delay share a band. prio supports 16 bands,
# so at most 15 distinct delays are accepted. Each destination gets its own u32 filter.
set -eu
if [ "$1" != -- ]; then
    # Docker's interface numbering needn't be stable: select the private IP.
    dev=$(ip -o -4 addr show to "$LAB_ADDR/32" | awk 'NR == 1 {print $2}')
    if [ -z "$dev" ]; then
        echo "No data interface for $LAB_ADDR" >&2
        exit 1
    fi

    # Pass 1: collect distinct delays in first-seen order and validate them.
    delays=""
    count=0
    expect=address
    for arg in "$@"; do
        if [ "$arg" = -- ]; then
            break
        fi
        if [ "$expect" = delay ]; then
            case "$arg" in
                ''|*[!0-9]*|0) echo "Invalid delay: $arg" >&2; exit 1 ;;
            esac
            case " $delays " in
                *" $arg "*) ;;
                *) delays="$delays $arg"; count=$((count + 1)) ;;
            esac
            expect=address
        else
            expect=delay
        fi
    done
    if [ "$count" -gt 15 ]; then
        echo "At most 15 distinct delays fit in prio bands; got $count" >&2
        exit 1
    fi
    bands=$((count + 1))

    band_of() {
        n=2
        for d in $delays; do
            if [ "$d" = "$1" ]; then
                band=$n
                return 0
            fi
            n=$((n + 1))
        done
        return 1
    }

    if [ "$count" -gt 0 ]; then
        tc qdisc replace dev "$dev" root handle 1: prio bands "$bands" \
            priomap 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0

        # Pass 2: one netem queue per distinct delay.
        n=2
        for d in $delays; do
            tc qdisc replace dev "$dev" parent "1:$n" handle "$((n * 10)):" \
                netem limit 1000 delay "${d}ms"
            n=$((n + 1))
        done

        # Pass 3: one filter per destination, steering it into its delay's band.
        filter=1
        expect=address
        for arg in "$@"; do
            if [ "$arg" = -- ]; then
                break
            fi
            if [ "$expect" = delay ]; then
                band_of "$arg" || { echo "No band for delay $arg" >&2; exit 1; }
                tc filter replace dev "$dev" parent 1: protocol ip prio "$filter" \
                    u32 match ip dst "$address/32" flowid "1:$band"
                filter=$((filter + 1))
                expect=address
            else
                address=$arg
                expect=delay
            fi
        done
    fi

    while [ "$1" != -- ]; do
        shift
    done
fi
shift
if [ -n "${LAB_READY:-}" ]; then
    touch "$LAB_READY"
fi
exec "$@"
