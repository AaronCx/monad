#!/bin/bash
# TEMP: the mended test has to see what it is for, and to pass without it.
export SWT_EXPERIMENTAL_MAXIMUM_PARALLELIZATION_WIDTH=16
M=MonadKit/Sources/MonadModels/ConversationModel.swift; bad=0
t() { xcrun swift test --package-path MonadKit -j 4 --filter "$1" > out.txt 2>&1; c=$?; grep -E "error:|recorded an issue|never|✔ Test run with|✘ Test run with" out.txt | sort -u | head -12; grep -E "^✔ Test .* passed after (1[5-9]|[2-9][0-9]|1[0-9][0-9])\." out.txt | sort -u | head; echo "TEMP exit $c"; return $c; }
echo "TEMP == without the wait for the write before: has to be red, twice"
sed -i '' 's/await before?\.value/_ = before/' $M; grep -c "_ = before" $M
for i in 1 2; do t 'OutboxTests/theNewestWriteIsTheLast' && bad=1; done
echo "TEMP == with it again: has to be green, three times"
sed -i '' 's/_ = before/await before?.value/' $M
for i in 1 2 3; do t 'OutboxTests/theNewestWriteIsTheLast' || bad=1; done
echo "TEMP == the whole part, twice"
for i in 1 2; do t '^MonadModelsTests\.' || bad=1; done
echo "TEMP == bad: $bad"; exit $bad
