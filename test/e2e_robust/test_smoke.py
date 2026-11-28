def test_execute_result(kernel):
    run = kernel.run("1+1")
    assert run.reply["status"] == "ok"
    assert run.of_type("execute_result")[0].plain() == "2"


def test_variable_persists_across_cells(kernel):
    assert kernel.run("let counter = 41").reply["status"] == "ok"
    run = kernel.run("counter + 1")
    assert run.of_type("execute_result")[0].plain() == "42"
